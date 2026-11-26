CREATE TABLE wallets (
 id uuid PRIMARY KEY, player_id uuid NOT NULL, currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
 balance numeric NOT NULL CHECK(balance >= 0 AND balance <= 999999999999999999.99 AND scale(balance) <= 2),
 version integer NOT NULL DEFAULT 1 CHECK(version >= 1), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(player_id, currency)
);
CREATE TABLE wager_transactions (
 id uuid PRIMARY KEY, provider_id text NOT NULL, external_transaction_id text NOT NULL,
 idempotency_key text NOT NULL, payload_hash text NOT NULL, wallet_id uuid NOT NULL REFERENCES wallets(id),
 player_id uuid NOT NULL, round_id text NOT NULL, game_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
 status text NOT NULL CHECK(status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
 amount numeric NOT NULL CHECK(amount >= 0 AND amount <= 999999999999999999.99 AND scale(amount) <= 2), currency text NOT NULL,
 reference_external_transaction_id text, reference_transaction_id uuid REFERENCES wager_transactions(id), direction text CHECK(direction IN ('DEBIT','CREDIT')),
 failure_code text, command jsonb NOT NULL, result jsonb, attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours', created_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz,
 UNIQUE(provider_id, external_transaction_id), UNIQUE(provider_id, idempotency_key),
 CHECK((kind = 'LOSS' AND amount = 0 AND direction IS NULL) OR (kind <> 'LOSS' AND amount > 0)),
 CHECK(kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
 CHECK(status NOT IN ('REJECTED','FAILED') OR failure_code IS NOT NULL)
);
CREATE UNIQUE INDEX one_processed_reversal_per_kind ON wager_transactions(reference_transaction_id, kind)
 WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK');
CREATE INDEX pending_references_due ON wager_transactions(next_attempt_at) WHERE status = 'PENDING_REFERENCE';
CREATE TABLE wallet_ledger_entries (
 id uuid PRIMARY KEY, entry_no bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 wallet_id uuid NOT NULL REFERENCES wallets(id), transaction_id uuid NOT NULL REFERENCES wager_transactions(id),
 direction text NOT NULL CHECK(direction IN ('DEBIT','CREDIT')), currency text NOT NULL,
 amount numeric NOT NULL CHECK(amount > 0 AND amount <= 999999999999999999.99 AND scale(amount) <= 2),
 balance_before numeric NOT NULL CHECK(balance_before >= 0 AND scale(balance_before) <= 2),
 balance_after numeric NOT NULL CHECK(balance_after >= 0 AND balance_after <= 999999999999999999.99 AND scale(balance_after) <= 2),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(transaction_id, wallet_id),
 CHECK(balance_after = balance_before + CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
);
CREATE INDEX ledger_wallet_cursor ON wallet_ledger_entries(wallet_id, entry_no);
CREATE TABLE inbox_messages (
 consumer_name text NOT NULL, message_id text NOT NULL, payload_hash text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(consumer_name, message_id)
);
CREATE TABLE outbox_messages (
 id uuid PRIMARY KEY, transaction_id uuid NOT NULL REFERENCES wager_transactions(id), aggregate_id uuid NOT NULL,
 event_type text NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz,
 lease_token uuid, leased_until timestamptz, UNIQUE(transaction_id, event_type)
);
CREATE INDEX outbox_due ON outbox_messages(next_attempt_at) WHERE published_at IS NULL;
CREATE FUNCTION reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'IMMUTABLE_LEDGER' USING ERRCODE = '23514'; END $$;
CREATE TRIGGER immutable_ledger BEFORE UPDATE OR DELETE OR TRUNCATE ON wallet_ledger_entries
 FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
CREATE FUNCTION check_wallet_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'INSERT' THEN
  IF NEW.version <> 1 THEN RAISE EXCEPTION 'INVALID_INITIAL_VERSION' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.currency <> OLD.currency OR NEW.player_id <> OLD.player_id OR NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at THEN
  RAISE EXCEPTION 'IMMUTABLE_WALLET_IDENTITY' USING ERRCODE = '23514';
 END IF;
 IF (NEW.balance <> OLD.balance AND NEW.version <> OLD.version + 1) OR (NEW.balance = OLD.balance AND NEW.version <> OLD.version) THEN
  RAISE EXCEPTION 'INVALID_WALLET_VERSION' USING ERRCODE = '23514';
 END IF;
 NEW.updated_at := CASE WHEN NEW.balance <> OLD.balance THEN clock_timestamp() ELSE OLD.updated_at END;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_version BEFORE INSERT OR UPDATE ON wallets FOR EACH ROW EXECUTE FUNCTION check_wallet_version();
CREATE FUNCTION check_transaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status IN ('PROCESSED','REJECTED','FAILED') AND NEW IS DISTINCT FROM OLD THEN
  RAISE EXCEPTION 'TERMINAL_TRANSACTION' USING ERRCODE = '23514';
 END IF;
 IF (NEW.provider_id, NEW.external_transaction_id, NEW.idempotency_key, NEW.payload_hash, NEW.wallet_id, NEW.player_id, NEW.round_id, NEW.game_id, NEW.kind, NEW.amount, NEW.currency, NEW.command, NEW.reference_external_transaction_id)
 IS DISTINCT FROM (OLD.provider_id, OLD.external_transaction_id, OLD.idempotency_key, OLD.payload_hash, OLD.wallet_id, OLD.player_id, OLD.round_id, OLD.game_id, OLD.kind, OLD.amount, OLD.currency, OLD.command, OLD.reference_external_transaction_id) THEN
  RAISE EXCEPTION 'IMMUTABLE_TRANSACTION_INPUT' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER transaction_state BEFORE UPDATE ON wager_transactions FOR EACH ROW EXECUTE FUNCTION check_transaction_update();
CREATE FUNCTION check_ledger_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous numeric; tx wager_transactions%ROWTYPE; w wallets%ROWTYPE;
BEGIN
 SELECT * INTO w FROM wallets WHERE id = NEW.wallet_id FOR UPDATE;
 SELECT * INTO tx FROM wager_transactions WHERE id = NEW.transaction_id;
 SELECT balance_after INTO previous FROM wallet_ledger_entries WHERE wallet_id = NEW.wallet_id ORDER BY entry_no DESC LIMIT 1;
 IF NEW.balance_before <> coalesce(previous, 0) OR tx.status <> 'PROCESSED' OR tx.kind = 'LOSS'
 OR (tx.wallet_id, tx.amount, tx.currency, tx.direction) IS DISTINCT FROM (NEW.wallet_id, NEW.amount, NEW.currency, NEW.direction)
 OR w.currency <> NEW.currency THEN RAISE EXCEPTION 'INVALID_LEDGER_CHAIN' USING ERRCODE = '23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER ledger_chain BEFORE INSERT ON wallet_ledger_entries FOR EACH ROW EXECUTE FUNCTION check_ledger_chain();
CREATE FUNCTION check_financial_commit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE wid uuid; current_balance numeric; last_balance numeric; t wager_transactions%ROWTYPE;
BEGIN
 IF TG_TABLE_NAME = 'wallets' THEN wid := NEW.id; ELSE wid := NEW.wallet_id; END IF;
 SELECT balance INTO current_balance FROM wallets WHERE id = wid;
 SELECT balance_after INTO last_balance FROM wallet_ledger_entries WHERE wallet_id = wid ORDER BY entry_no DESC LIMIT 1;
 IF current_balance <> coalesce(last_balance, 0) THEN RAISE EXCEPTION 'WALLET_LEDGER_MISMATCH' USING ERRCODE = '23514'; END IF;
 IF TG_TABLE_NAME = 'wager_transactions' THEN
  SELECT * INTO t FROM wager_transactions WHERE id = NEW.id;
  IF t.status = 'PROCESSED' AND t.kind <> 'LOSS' AND NOT EXISTS(SELECT 1 FROM wallet_ledger_entries WHERE transaction_id = t.id) THEN
   RAISE EXCEPTION 'MISSING_LEDGER' USING ERRCODE = '23514';
  END IF;
  IF t.status IN ('REJECTED','FAILED') AND EXISTS(SELECT 1 FROM wallet_ledger_entries WHERE transaction_id = t.id) THEN
   RAISE EXCEPTION 'UNEXPECTED_LEDGER' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER wallet_projection AFTER INSERT OR UPDATE ON wallets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_financial_commit();
CREATE CONSTRAINT TRIGGER transaction_projection AFTER INSERT OR UPDATE ON wager_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_financial_commit();
CREATE CONSTRAINT TRIGGER ledger_projection AFTER INSERT ON wallet_ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_financial_commit();
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'wagering_app') THEN
  GRANT SELECT, INSERT, UPDATE ON wallets, wager_transactions, inbox_messages, outbox_messages TO wagering_app;
  GRANT SELECT, INSERT ON wallet_ledger_entries TO wagering_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO wagering_app;
 END IF;
END $$;
