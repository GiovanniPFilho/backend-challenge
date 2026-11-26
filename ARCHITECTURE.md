# Architecture and decisions

## Scope and priorities

The original challenge in docs/CHALLENGE.md is authoritative. Financial correctness comes before optional throughput and UI features. The same NestJS code runs in three independent processes; each can serve HTTP, consume SQS, retry missing references and publish outbox events. PostgreSQL is the final authority. Redis admission counters do not participate in financial correctness.

## Layers and persistence

Domain classes have private construction, explicit factories, encapsulated transitions and rehydrate paths. They have no NestJS/ORM imports. Application use cases coordinate explicit SQL transactions through one MikroORM adapter. Wallets use an EntitySchema and a fresh EntityManager per operation, with PESSIMISTIC_WRITE row locks and explicit flush. Audit/idempotency/outbox queries use parameterized PostgreSQL SQL through that same transactional EntityManager; this keeps conditional uniqueness and lock semantics visible. This is a layered application, not a claim of fully framework-independent application services. A generic repository framework was deliberately avoided.

MikroORM is preferred by the challenge. TypeORM could implement the same guarantees, but adds no benefit here. PostgreSQL READ COMMITTED plus a locked wallet serializes changes to the same balance and referenced reversals. Different wallets retain parallelism. An optimistic version loop or conditional UPDATE is possible but would add more retry paths. Wallet version is an explicit domain counter, not an ORM version decorator: it starts at one and only changes with balance.

## Exact money

Money stores a Decimal with precision 40. External amounts are decimal strings with exactly two fractional digits, no exponent, whitespace, leading zeros, negatives or silent rounding. Monetary magnitude is capped at 999999999999999999.99. The database uses numeric with scale/range checks, without a coercive scale that silently rounds raw inserts. ORM mapping and raw query results preserve strings. Negative intermediate values are allowed for subtraction/reconciliation, not incoming commands or wallet balances. Currency codes are validated with the runtime ISO currency list. Deployment accepts BRL; domain tests include USD conflicts.

## Financial schema

- wallets: unique player/currency, nonnegative exact balance, explicit version.
- wager_transactions: provider-scoped unique external ID and idempotency key; input hash, original result, reference, status and durable retry schedule.
- wallet_ledger_entries: unique transaction/wallet; exact arithmetic; immutable rows and a monotonic cursor sequence.
- inbox_messages: unique consumer/message ID and canonical content hash.
- outbox_messages: unique transaction/event type, durable payload, attempts and expiring publication lease.

Before-insert ledger validation takes the wallet lock and checks continuity with the previous entry and agreement with the transaction. Deferred commit triggers check that the stored wallet equals the last immutable ledger balance and that processed financial transactions have a ledger entry. This avoids summing the entire history on every write. Reconciliation independently sums the history in one SQL snapshot. Ledger update/delete/truncate is blocked; the application role has no deletion/schema privileges. No cascading audit deletion is configured.

## Idempotency and original results

The HTTP header is mandatory; the queue uses data.idempotencyKey. No key is silently invented. Keys are scoped by verified provider; external IDs have a separate provider-scoped uniqueness constraint. Reusing a key with a different business hash returns 409; reusing an external ID with another key also returns 409. A replay returns the stored result and its original balance with idempotentReplay=true. Pending-reference replays report pending until resolution, then return the stored terminal result.

Hash: SHA-256 of JSON.stringify of the validated business object, recursively sorting object keys by UTF-16 lexical order, preserving array order and excluding undefined properties. Headers, idempotency key and transport metadata are not part of the business hash. Strict contracts forbid unknown properties. Inbox content hashes additionally bind the idempotency key to the business command. A same-ID/different-payload inbox delivery is a conflict and goes to DLQ.

## States and operation interpretation

PENDING -> PENDING_REFERENCE | PROCESSED | REJECTED | FAILED.
PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED; polling may retain PENDING_REFERENCE.
PROCESSED, REJECTED and FAILED are terminal. Domain and database prevent mutation.
FAILED is reserved for an identifiable permanent infrastructure failure; malformed envelopes go to DLQ, and a transient database outage is not falsely represented as a business rejection. A DLQ message may have no transaction row when persistence was impossible. No public administrative state-changing endpoint is provided.

OPENING is internal, positive only, and atomic with wallet creation; wallet version remains one. Zero opening produces no transaction/ledger/event. LOSS must carry zero, produces a processed event but no ledger or balance event. BET/WIN/REFUND/ROLLBACK require positive amounts. WIN may omit its BET reference. If supplied, the reference is validated and missing references wait. BET and LOSS do not accept references.

REFUND can reverse only a processed BET. ROLLBACK can reverse BET/WIN/REFUND. References must match provider/player/wallet/currency/round; game identity is not additionally required by the challenge. Amount must match exactly. Partial reversals and self references are rejected. A partial unique index prevents a second processed reversal of the same type. REFUND and ROLLBACK on the same original BET are not jointly prohibited: this follows the challenge's explicit per-type rule rather than silently adding a different financial rule. Reversing a credit requires sufficient available balance, with a distinct failure code.

## Missing references

An absent or nonterminal reference persists as PENDING_REFERENCE with its original event context. The scheduled worker uses the same wallet lock, rechecks current transaction state, and backs off from one second up to five minutes. A durable 24-hour deadline ends an unresolved reference with REFERENCE_NOT_FOUND_EXPIRED and a rejection event. A reference already resolvable when retried is validated and applied even after the deadline: worker downtime must not invalidate a valid operation. This also accepts a late reference if it becomes visible before the expiry retry. Terminal invalid references reject immediately. Polling does not emit duplicate pending events. Self references reject immediately; longer missing-reference cycles expire.

## SQS, outbox and recovery

Queues: wager-transactions.fifo, wager-transactions-dlq.fifo; wager-events.fifo is an explicit output destination, never a command input. FIFO wallet groups improve ordering, but database constraints and inbox enforce correctness even without broker suppression.

The consumer validates the internal envelope and domain identity, invokes the HTTP use case, commits inbox/financial state/outbox together, then calls DeleteMessage using the receipt handle. Persisted pending references transfer responsibility to the database worker and are acknowledged. Business rejection is terminal and acknowledged. Transient failures increase visibility with bounded exponential backoff; malformed/permanent inputs and exhausted attempts go to DLQ. Source deletion follows confirmed DLQ publication. SIGTERM stops new reads, renews visibility while handling messages and drains work; unfinished messages have visibility returned after the grace period.

Outbox claims use FOR UPDATE SKIP LOCKED and a 30-second expiring lease with a fencing token. Publication happens outside SQL. Completion updates require the same lease token. Failures retain events and back off to five minutes. A crash after commit is recovered from the database; a crash after send may duplicate delivery. Stable eventId is the consumer deduplication key. Exactly-once transport and strict notification ordering across publishers are not claimed. Both publication and consumption batches wait for every member to settle before returning a failure, so shutdown tracks remaining work. Integration tests demonstrate a downstream durable inbox even when broker deduplication is bypassed. Consumers of financial outputs must not blindly credit wallets from these notification events.

## HTTP and error policy

201 wallet created; 200 processed/replayed result or successful query; 202 persisted pending operation; 400 malformed input; 401 invalid/missing identity; 403 missing administrative permission; 404 absent or unauthorized resource; 409 identity/key conflict; 422 persisted business rejection; 429 admission quota; 503 transient infrastructure/admission failure. Unknown programming faults return generic 500 without internals.

Failure codes include INSUFFICIENT_FUNDS, REVERSAL_INSUFFICIENT_FUNDS, REFERENCE_ALREADY_REVERSED, REFERENCE_CONTEXT_MISMATCH, REFERENCE_AMOUNT_MISMATCH, INVALID_REFERENCE_KIND, INVALID_REFERENCE_STATUS, SELF_REFERENCE, REFERENCE_NOT_FOUND_EXPIRED and MONEY_OUT_OF_RANGE. Correct/retry behavior follows HTTP class plus stable machine-readable codes.

## Operational choices and limitations

Reconciliation reads balance and summed ledger in one statement, returns difference and never repairs silently. Cursor pages order by immutable entry_no, are wallet-bound and opaque; the cursor is not an authorization credential. Liveness does not require dependencies; readiness checks PostgreSQL, SQS and Redis and caches the result for one second to prevent probe amplification. JSON logs omit financial bodies, credentials and personal identifiers. Metrics have bounded status/component labels, not wallet/provider IDs.

MiniStack is used by default so evaluation does not require a LocalStack license/token. Both are allowed by the challenge. Compose is a local development/evaluation topology, not a production deployment: localhost-published ports, public fixture credentials, development Keycloak, one PostgreSQL/Redis/emulator. Redis quotas reset after Redis restart; this never resets financial idempotency. Redis itself is not made highly available. Multi-account test queues are separate from demo queues. Optional double-entry bookkeeping, load benchmark, distributed tracing and dashboards are not implemented; no RPS claim is made.

Run the complete Docker suite before delivery on a Docker-capable machine. Native PostgreSQL/Redis/MiniStack tests and Compose configuration validation do not prove container image startup or Keycloak realm import. See docs/verification.md for evidence from this session.
