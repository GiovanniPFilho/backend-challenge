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
async function fixture() {
  const playerId = randomUUID();
  const w = await service.openWallet({
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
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
test("replay preserves original balance after later movements; LOSS does not change version or ledger", async () => {
  const bet = await fixture();
  const key = randomUUID();
  const first = await service.process(bet, key);
  await service.process(
    { ...bet, kind: "WIN", externalTransactionId: randomUUID() },
    randomUUID(),
  );
  const replay = await service.process(bet, key);
  expect(replay.balance.amount).toBe("90.00");
  expect(replay.idempotentReplay).toBe(true);
  const before = await service.getWallet(bet.walletId);
  const loss = await service.process(
    {
      ...bet,
      kind: "LOSS",
      externalTransactionId: randomUUID(),
      money: { amount: "0.00", currency: "BRL" },
    },
    randomUUID(),
  );
  expect(loss.status).toBe("PROCESSED");
  expect((await service.getWallet(bet.walletId)).version).toBe(before.version);
  expect(
    await db.rows(
      "SELECT id FROM wallet_ledger_entries WHERE transaction_id = ?",
      [loss.transactionId],
    ),
  ).toHaveLength(0);
  expect(
    await db.rows(
      "SELECT id FROM outbox_messages WHERE transaction_id = ? AND event_type = 'WagerTransactionProcessed'",
      [loss.transactionId],
    ),
  ).toHaveLength(1);
  expect(
    await db.rows(
      "SELECT id FROM outbox_messages WHERE transaction_id = ? AND event_type = 'WalletBalanceChanged'",
      [loss.transactionId],
    ),
  ).toHaveLength(0);
  expect(
    (
      (await service.getTransaction(first.transactionId)) as {
        transactionId: string;
      }
    ).transactionId,
  ).toBe(first.transactionId);
  expect(
    (
      (await service.getProviderTransaction(
        bet.providerId,
        bet.externalTransactionId,
      )) as { transactionId: string }
    ).transactionId,
  ).toBe(first.transactionId);
  expect((await service.reconcile(bet.walletId)).consistent).toBe(true);
});
interface Page {
  items: Array<{ id: string }>;
  nextCursor: string | null;
}
test("opaque wallet-bound cursor remains stable when new entries are appended", async () => {
  const bet = await fixture();
  await service.process(bet, randomUUID());
  const first = (await service.ledger(bet.walletId, undefined, 1)) as Page;
  await service.process(
    { ...bet, kind: "WIN", externalTransactionId: randomUUID() },
    randomUUID(),
  );
  const second = (await service.ledger(
    bet.walletId,
    first.nextCursor!,
    1,
  )) as Page;
  const third = (await service.ledger(
    bet.walletId,
    second.nextCursor!,
    1,
  )) as Page;
  expect(
    new Set(
      [...first.items, ...second.items, ...third.items].map((row) => row.id),
    ).size,
  ).toBe(3);
  expect(third.nextCursor).toBeNull();
  const other = await fixture();
  await expect(
    service.ledger(other.walletId, first.nextCursor!, 1),
  ).rejects.toThrow("INVALID_CURSOR");
});
test("out-of-range cursor is a client error, not a database failure", async () => {
  const bet = await fixture();
  const cursor = Buffer.from(
    JSON.stringify({ walletId: bet.walletId, after: "9999999999999999999" }),
  ).toString("base64url");
  await expect(service.ledger(bet.walletId, cursor, 10)).rejects.toThrow(
    "INVALID_CURSOR",
  );
});
