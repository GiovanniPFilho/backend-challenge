import { randomUUID } from "node:crypto";
import type { SqlManager } from "../infrastructure/database";
import { Database } from "../infrastructure/database";
import { AppError, assert } from "../domain/errors";
import { Money, type MoneyProps } from "../domain/money";
import {
  decideEffect,
  WalletLedgerEntry,
  WagerTransaction,
  type Command,
  type Reference,
  type Status,
  type Direction,
} from "../domain/wagering";
import {
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WagerTransactionPendingReference,
  WalletBalanceChanged,
  eventProps,
  type IntegrationEvent,
} from "../domain/events";
export interface ProcessingResult {
  transactionId: string;
  status: Status;
  balance: MoneyProps;
  idempotentReplay: boolean;
  failureCode?: string;
}
export interface TransactionRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  idempotency_key: string;
  payload_hash: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: Reference["kind"];
  status: Status;
  amount: string;
  currency: string;
  direction?: Direction;
  reference_transaction_id?: string;
  command: Command;
  result: ProcessingResult;
  failure_code?: string;
  attempts: number;
  expires_at: Date;
}
export interface EventContext {
  correlationId: string;
  causationId?: string;
}
export async function enqueue(
  em: SqlManager,
  transactionId: string,
  event: IntegrationEvent<Record<string, unknown>>,
): Promise<void> {
  await em.execute(
    "INSERT INTO outbox_messages(id, transaction_id, aggregate_id, event_type, payload) VALUES (?,?,?,?,?::jsonb) ON CONFLICT(transaction_id,event_type) DO NOTHING",
    [
      event.eventId,
      transactionId,
      event.aggregateId,
      event.eventType,
      JSON.stringify(event.toJSON()),
    ],
  );
}
export function referenceFrom(row: TransactionRow): Reference {
  return {
    ...row.command,
    id: row.id,
    kind: row.kind,
    status: row.status,
    direction: row.direction,
    money: { amount: row.amount, currency: row.currency },
  };
}
export async function applyTransaction(
  db: Database,
  em: SqlManager,
  row: TransactionRow,
  command: Command,
  ctx: EventContext,
  expired = false,
): Promise<ProcessingResult> {
  const { record, wallet } = await db.lockedWallet(em, command.walletId);
  const before = wallet.balance;
  const tx = WagerTransaction.rehydrate({
    id: row.id,
    command,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    status: row.status,
  });
  let reference: Reference | undefined;
  let direction: Direction | undefined;
  try {
    assert(wallet.playerId === command.playerId, "WALLET_PLAYER_MISMATCH");
    assert(record.currency === command.money.currency, "CURRENCY_MISMATCH");
    if (command.referenceExternalTransactionId) {
      assert(
        command.referenceExternalTransactionId !==
          command.externalTransactionId,
        "SELF_REFERENCE",
      );
      const refs = await em.execute<TransactionRow[]>(
        "SELECT * FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?",
        [command.providerId, command.referenceExternalTransactionId],
      );
      if (
        !refs[0] ||
        ["PENDING", "PENDING_REFERENCE"].includes(refs[0].status)
      ) {
        if (expired) throw new AppError("REFERENCE_NOT_FOUND_EXPIRED");
        const firstPending = tx.status !== "PENDING_REFERENCE";
        if (firstPending) tx.markPendingReference();
        const result: ProcessingResult = {
          transactionId: row.id,
          status: "PENDING_REFERENCE",
          balance: before.toJSON(),
          idempotentReplay: false,
        };
        const wait = Math.min(300_000, 1000 * 2 ** Math.min(row.attempts, 18));
        await em.execute(
          "UPDATE wager_transactions SET status = 'PENDING_REFERENCE', result = ?::jsonb, attempts = attempts + 1, next_attempt_at = now() + (? * interval '1 millisecond') WHERE id = ?",
          [JSON.stringify(result), wait, row.id],
        );
        if (firstPending)
          await enqueue(
            em,
            row.id,
            WagerTransactionPendingReference.from(
              eventProps(
                row.id,
                ctx.correlationId,
                { transactionId: row.id, walletId: wallet.id },
                ctx.causationId,
              ),
            ),
          );
        return result;
      }
      reference = referenceFrom(refs[0]);
    }
    direction = decideEffect(command, reference);
    if (["REFUND", "ROLLBACK"].includes(command.kind) && reference) {
      const prior = await em.execute<{ id: string }[]>(
        "SELECT id FROM wager_transactions WHERE reference_transaction_id = ? AND kind = ? AND status = 'PROCESSED'",
        [reference.id, command.kind],
      );
      assert(!prior.length, "REFERENCE_ALREADY_REVERSED");
    }
    if (direction === "DEBIT")
      wallet.debit(Money.from(command.money), command.kind === "ROLLBACK");
    if (direction === "CREDIT") wallet.credit(Money.from(command.money));
    tx.markProcessed(reference?.id, new Date());
  } catch (error) {
    if (!(error instanceof AppError) || error.httpStatus !== 422) throw error;
    tx.reject(error.code);
  }
  const result: ProcessingResult = {
    transactionId: row.id,
    status: tx.status,
    balance: wallet.balance.toJSON(),
    idempotentReplay: false,
    ...(tx.state.failureCode ? { failureCode: tx.state.failureCode } : {}),
  };
  await em.execute(
    "UPDATE wager_transactions SET status = ?, reference_transaction_id = ?, direction = ?, failure_code = ?, result = ?::jsonb, processed_at = now(), next_attempt_at = NULL WHERE id = ?",
    [
      tx.status,
      reference?.id ?? null,
      tx.status === "PROCESSED" ? (direction ?? null) : null,
      result.failureCode ?? null,
      JSON.stringify(result),
      row.id,
    ],
  );
  if (tx.status === "PROCESSED" && direction) {
    const entry = WalletLedgerEntry.create({
      id: randomUUID(),
      walletId: wallet.id,
      transactionId: row.id,
      direction,
      money: Money.from(command.money),
      balanceBefore: before,
      balanceAfter: wallet.balance,
      createdAt: new Date(),
    });
    record.balance = wallet.balance.toString();
    record.version = wallet.version;
    await em.flush();
    await em.execute(
      "INSERT INTO wallet_ledger_entries(id,wallet_id,transaction_id,direction,currency,amount,balance_before,balance_after) VALUES (?,?,?,?,?,?,?,?)",
      [
        entry.id,
        wallet.id,
        row.id,
        direction,
        record.currency,
        entry.money.toString(),
        before.toString(),
        wallet.balance.toString(),
      ],
    );
    await enqueue(
      em,
      row.id,
      WalletBalanceChanged.from(
        eventProps(
          wallet.id,
          ctx.correlationId,
          {
            walletId: wallet.id,
            transactionId: row.id,
            direction,
            money: entry.money.toJSON(),
            balanceBefore: before.toJSON(),
            balanceAfter: wallet.balance.toJSON(),
            walletVersion: wallet.version,
          },
          ctx.causationId,
        ),
      ),
    );
  }
  const props = eventProps(
    row.id,
    ctx.correlationId,
    {
      transactionId: row.id,
      walletId: wallet.id,
      status: tx.status,
      failureCode: result.failureCode,
    },
    ctx.causationId,
  );
  await enqueue(
    em,
    row.id,
    tx.status === "PROCESSED"
      ? WagerTransactionProcessed.from(props)
      : WagerTransactionRejected.from(props),
  );
  return result;
}
