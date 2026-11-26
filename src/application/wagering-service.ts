import {
  WalletService,
  type WalletView,
  type ReconciliationView,
} from "./wallet-service";
import { readScope, readArguments } from "../infrastructure/authorized-query";
import { randomUUID } from "node:crypto";
import { Database, sqlState } from "../infrastructure/database";
import { AppError, assert } from "../domain/errors";
import { InboxMessage } from "../domain/events";
import { canonicalHash, idempotencyKey, parseCommand } from "./contracts";
import { SYSTEM, authorizePlayer, type Actor } from "./identity";
import {
  applyTransaction,
  type EventContext,
  type ProcessingResult,
  type TransactionRow,
} from "./financial-engine";
import type { Command } from "../domain/wagering";
export interface ProcessContext extends Partial<EventContext> {
  actor?: Actor;
  inbox?: { consumerName: string; messageId: string };
}
export class WageringService {
  private readonly wallets: WalletService;
  constructor(readonly db: Database) {
    this.wallets = new WalletService(db);
  }
  openWallet(input: unknown, actor: Actor = SYSTEM): Promise<WalletView> {
    return this.wallets.openWallet(input, actor);
  }
  getWallet(id: string, actor: Actor = SYSTEM): Promise<WalletView> {
    return this.wallets.getWallet(id, actor);
  }
  ledger(
    id: string,
    cursor: string | undefined,
    limit: number,
    actor: Actor = SYSTEM,
  ): Promise<object> {
    return this.wallets.ledger(id, cursor, limit, actor);
  }
  reconcile(id: string, actor: Actor = SYSTEM): Promise<ReconciliationView> {
    return this.wallets.reconcile(id, actor);
  }
  async process(
    input: unknown,
    keyInput: unknown,
    ctx: ProcessContext = {},
  ): Promise<ProcessingResult> {
    const command = parseCommand(input);
    const key = idempotencyKey(keyInput);
    const hash = canonicalHash(command);
    authorizePlayer(ctx.actor ?? SYSTEM, command.playerId, command.providerId);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.accept(command, key, hash, ctx);
      } catch (error) {
        if (
          ["23505", "40P01", "40001"].includes(sqlState(error) ?? "") &&
          attempt < 2
        ) {
          await Bun.sleep(20 * 2 ** attempt);
          continue;
        }
        throw error;
      }
    }
  }
  private async accept(
    command: Command,
    key: string,
    hash: string,
    ctx: ProcessContext,
  ): Promise<ProcessingResult> {
    return this.db.transaction(async (em) => {
      await this.db.lockedWallet(em, command.walletId, ctx.actor ?? SYSTEM);
      if (ctx.inbox) {
        const inbox = InboxMessage.receive(
          ctx.inbox.consumerName,
          ctx.inbox.messageId,
          canonicalHash({ command, key }),
        );
        await em.execute(
          "INSERT INTO inbox_messages(consumer_name,message_id,payload_hash) VALUES (?,?,?) ON CONFLICT DO NOTHING",
          [inbox.consumerName, inbox.messageId, inbox.payloadHash],
        );
        const rows = await em.execute<{ payload_hash: string }[]>(
          "SELECT payload_hash FROM inbox_messages WHERE consumer_name = ? AND message_id = ?",
          [inbox.consumerName, inbox.messageId],
        );
        assert(
          rows[0]?.payload_hash === inbox.payloadHash,
          "INBOX_PAYLOAD_CONFLICT",
          409,
        );
        inbox.markProcessed(new Date());
      }
      const existing = await em.execute<TransactionRow[]>(
        "SELECT * FROM wager_transactions WHERE provider_id = ? AND (idempotency_key = ? OR external_transaction_id = ?)",
        [command.providerId, key, command.externalTransactionId],
      );
      const byKey = existing.find((row) => row.idempotency_key === key);
      if (byKey) {
        assert(byKey.payload_hash === hash, "IDEMPOTENCY_CONFLICT", 409);
        return { ...byKey.result, idempotentReplay: true };
      }
      assert(existing.length === 0, "EXTERNAL_ID_CONFLICT", 409);
      const id = randomUUID();
      const rows = await em.execute<TransactionRow[]>(
        "INSERT INTO wager_transactions(id,provider_id,external_transaction_id,idempotency_key,payload_hash,wallet_id,player_id,round_id,game_id,kind,status,amount,currency,reference_external_transaction_id,command) VALUES (?,?,?,?,?,?,?,?,?,?,'PENDING',?,?,?,?::jsonb) RETURNING *",
        [
          id,
          command.providerId,
          command.externalTransactionId,
          key,
          hash,
          command.walletId,
          command.playerId,
          command.roundId,
          command.gameId,
          command.kind,
          command.money.amount,
          command.money.currency,
          command.referenceExternalTransactionId ?? null,
          JSON.stringify(command),
        ],
      );
      return applyTransaction(this.db, em, rows[0]!, command, {
        correlationId: ctx.correlationId ?? id,
        causationId: ctx.inbox?.messageId ?? ctx.causationId,
      });
    });
  }
  async retryPending(id: string): Promise<ProcessingResult | undefined> {
    const candidate = (
      await this.db.rows<TransactionRow>(
        "SELECT * FROM wager_transactions WHERE id = ?",
        [id],
      )
    )[0];
    if (!candidate) return;
    return this.db.transaction(async (em) => {
      await this.db.lockedWallet(em, candidate.wallet_id);
      const row = (
        await em.execute<TransactionRow[]>(
          "SELECT * FROM wager_transactions WHERE id = ? AND status = 'PENDING_REFERENCE' AND next_attempt_at <= now() FOR UPDATE",
          [id],
        )
      )[0];
      if (!row) return;
      const context = (
        await em.execute<{ correlation_id: string; causation_id?: string }[]>(
          "SELECT payload->>'correlationId' AS correlation_id,payload->>'causationId' AS causation_id FROM outbox_messages WHERE transaction_id = ? AND event_type = 'WagerTransactionPendingReference'",
          [row.id],
        )
      )[0];
      return applyTransaction(
        this.db,
        em,
        row,
        parseCommand(row.command),
        {
          correlationId: context?.correlation_id ?? row.id,
          causationId: context?.causation_id,
        },
        new Date(row.expires_at).getTime() <= Date.now(),
      );
    });
  }
  async getTransaction(id: string, actor: Actor = SYSTEM): Promise<object> {
    return this.transactionQuery("id = ?", [id], actor);
  }
  async getProviderTransaction(
    providerId: string,
    externalId: string,
    actor: Actor = SYSTEM,
  ): Promise<object> {
    return this.transactionQuery(
      "provider_id = ? AND external_transaction_id = ?",
      [providerId, externalId],
      actor,
    );
  }
  private async transactionQuery(
    where: string,
    args: string[],
    actor: Actor,
  ): Promise<object> {
    const row = (
      await this.db.rows<TransactionRow>(
        "SELECT * FROM wager_transactions WHERE " +
          where +
          readScope(actor, true),
        [...args, ...readArguments(actor, true)],
      )
    )[0];
    assert(row, "TRANSACTION_NOT_FOUND", 404);
    authorizePlayer(actor, row.player_id, row.provider_id);
    return {
      ...row.result,
      providerId: row.provider_id,
      externalTransactionId: row.external_transaction_id,
      failureCode: row.failure_code ?? undefined,
    };
  }
}
