import { beforeAll, afterAll, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../support/database";
import type { Database } from "../../src/infrastructure/database";
import { WageringService } from "../../src/application/wagering-service";
let db: Database;
let service: WageringService;
beforeAll(async () => {
  db = await testDatabase();
  service = new WageringService(db);
});
afterAll(async () => {
  await db?.close();
});
async function fixture(balance = "100.00") {
  const playerId = randomUUID();
  const w = await service.openWallet({
    playerId,
    initialBalance: { amount: balance, currency: "BRL" },
  });
  return {
    providerId: "provider-a",
    externalTransactionId: randomUUID(),
    playerId,
    walletId: w.id,
    roundId: "r",
    gameId: "g",
    kind: "BET",
    money: { amount: "10.00", currency: "BRL" },
  };
}
for (const kind of ["REFUND", "ROLLBACK"])
  test(
    kind + " arriving before BET survives reconnect and is applied only once",
    async () => {
      const bet = await fixture();
      const key = randomUUID();
      const reverse = {
        ...bet,
        kind,
        externalTransactionId: randomUUID(),
        referenceExternalTransactionId: bet.externalTransactionId,
      };
      const pending = await service.process(reverse, key);
      expect(pending.status).toBe("PENDING_REFERENCE");
      await service.process(bet, randomUUID());
      await db.rows(
        "UPDATE wager_transactions SET next_attempt_at = now() WHERE id = ?",
        [pending.transactionId],
      );
      const restarted = await testDatabase();
      try {
        expect(
          (
            await new WageringService(restarted).retryPending(
              pending.transactionId,
            )
          )?.status,
        ).toBe("PROCESSED");
      } finally {
        await restarted.close();
      }
      expect((await service.process(reverse, key)).status).toBe("PROCESSED");
      expect((await service.reconcile(bet.walletId)).storedBalance.amount).toBe(
        "100.00",
      );
      const repeated = await service.process(
        { ...reverse, externalTransactionId: randomUUID() },
        randomUUID(),
      );
      expect(repeated.failureCode).toBe("REFERENCE_ALREADY_REVERSED");
    },
  );
test("rollback of a spent WIN has a distinct auditable insufficient-funds rejection", async () => {
  const base = await fixture("0.00");
  const win = { ...base, kind: "WIN" };
  await service.process(win, randomUUID());
  await service.process(
    { ...base, externalTransactionId: randomUUID() },
    randomUUID(),
  );
  const result = await service.process(
    {
      ...base,
      kind: "ROLLBACK",
      externalTransactionId: randomUUID(),
      referenceExternalTransactionId: win.externalTransactionId,
    },
    randomUUID(),
  );
  expect(result.failureCode).toBe("REVERSAL_INSUFFICIENT_FUNDS");
  expect((await service.reconcile(base.walletId)).storedBalance.amount).toBe(
    "0.00",
  );
});
test("expired missing reference is rejected and emits exactly one rejection event", async () => {
  const base = await fixture();
  const pending = await service.process(
    { ...base, kind: "REFUND", referenceExternalTransactionId: randomUUID() },
    randomUUID(),
  );
  await db.rows(
    "UPDATE wager_transactions SET expires_at = now() - interval '1 second', next_attempt_at = now() WHERE id = ?",
    [pending.transactionId],
  );
  expect((await service.retryPending(pending.transactionId))?.failureCode).toBe(
    "REFERENCE_NOT_FOUND_EXPIRED",
  );
  expect(
    await db.rows(
      "SELECT id FROM outbox_messages WHERE transaction_id = ? AND event_type = 'WagerTransactionRejected'",
      [pending.transactionId],
    ),
  ).toHaveLength(1);
});
test("a reference resolved before a delayed retry still applies after its deadline", async () => {
  const bet = await fixture();
  const pending = await service.process(
    {
      ...bet,
      kind: "REFUND",
      externalTransactionId: randomUUID(),
      referenceExternalTransactionId: bet.externalTransactionId,
    },
    randomUUID(),
  );
  await service.process(bet, randomUUID());
  await db.rows(
    "UPDATE wager_transactions SET expires_at = now() - interval '1 second', next_attempt_at = now() WHERE id = ?",
    [pending.transactionId],
  );
  expect((await service.retryPending(pending.transactionId))?.status).toBe(
    "PROCESSED",
  );
  expect((await service.reconcile(bet.walletId)).storedBalance.amount).toBe(
    "100.00",
  );
});
