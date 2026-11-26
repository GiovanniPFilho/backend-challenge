import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../support/database";
import { WageringService } from "../../src/application/wagering-service";
import type { Database } from "../../src/infrastructure/database";
let db: Database;
let service: WageringService;
const playerId = randomUUID();
beforeAll(async () => {
  db = await testDatabase();
  service = new WageringService(db);
});
afterAll(async () => {
  await db?.close();
});
test("opening, debit, original replay and rejected debit remain reconciled", async () => {
  const wallet = await service.openWallet({
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
  });
  const input = {
    providerId: "provider-a",
    externalTransactionId: randomUUID(),
    playerId,
    walletId: wallet.id,
    roundId: "r",
    gameId: "g",
    kind: "BET",
    money: { amount: "80.00", currency: "BRL" },
  };
  const first = await service.process(
    input,
    "key-" + input.externalTransactionId,
  );
  expect(first.status).toBe("PROCESSED");
  expect(first.balance.amount).toBe("20.00");
  const rejected = await service.process(
    { ...input, externalTransactionId: randomUUID() },
    randomUUID(),
  );
  expect(rejected.failureCode).toBe("INSUFFICIENT_FUNDS");
  expect(
    (await service.process(input, "key-" + input.externalTransactionId)).balance
      .amount,
  ).toBe("20.00");
  expect((await service.reconcile(wallet.id)).consistent).toBe(true);
});
test("conflicting payload cannot reuse a key or external identity", async () => {
  const playerId = randomUUID();
  const w = await service.openWallet({
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
  });
  const input = {
    providerId: "provider-a",
    externalTransactionId: randomUUID(),
    playerId,
    walletId: w.id,
    roundId: "r",
    gameId: "g",
    kind: "BET",
    money: { amount: "10.00", currency: "BRL" },
  };
  const key = randomUUID();
  await service.process(input, key);
  await expect(
    service.process(
      { ...input, money: { amount: "11.00", currency: "BRL" } },
      key,
    ),
  ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  await expect(service.process(input, randomUUID())).rejects.toThrow(
    "EXTERNAL_ID_CONFLICT",
  );
});
