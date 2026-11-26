import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../support/database";
import { WageringService } from "../../src/application/wagering-service";
import type { Database } from "../../src/infrastructure/database";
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
  const wallet = await service.openWallet({
    playerId,
    initialBalance: { amount: balance, currency: "BRL" },
  });
  return {
    providerId: "provider-a",
    externalTransactionId: randomUUID(),
    playerId,
    walletId: wallet.id,
    roundId: "r",
    gameId: "g",
    kind: "BET",
    money: { amount: "80.00", currency: "BRL" },
  };
}
test("50 parallel identical requests cause exactly one debit", async () => {
  const cmd = await fixture();
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 50 }, () => service.process(cmd, key)),
  );
  expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
  expect((await service.getWallet(cmd.walletId)).balance.amount).toBe("20.00");
  const entries = await db.rows<{ count: string }>(
    "SELECT count(*)::text AS count FROM wallet_ledger_entries WHERE wallet_id = ? AND direction = 'DEBIT'",
    [cmd.walletId],
  );
  expect(entries[0]?.count).toBe("1");
  expect((await service.reconcile(cmd.walletId)).consistent).toBe(true);
});
test("two competing 80.00 bets produce one processed and one rejected", async () => {
  const cmd = await fixture();
  const results = await Promise.all([
    service.process(cmd, randomUUID()),
    service.process(
      { ...cmd, externalTransactionId: randomUUID() },
      randomUUID(),
    ),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([
    "PROCESSED",
    "REJECTED",
  ]);
  expect((await service.reconcile(cmd.walletId)).storedBalance.amount).toBe(
    "20.00",
  );
});
test("three independent processes share database locks and persistent idempotency", async () => {
  const cmd = await fixture();
  const key = randomUUID();
  const processes = Array.from({ length: 3 }, () =>
    Bun.spawn(
      [
        process.execPath,
        "tests/support/process-command.ts",
        JSON.stringify(cmd),
        key,
      ],
      {
        env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
        stdout: "pipe",
        stderr: "pipe",
      },
    ),
  );
  const results = await Promise.all(
    processes.map(async (proc) => {
      const code = await proc.exited;
      const out = await new Response(proc.stdout).text();
      const error = await new Response(proc.stderr).text();
      expect(error).toBe("");
      expect(code).toBe(0);
      return JSON.parse(out);
    }),
  );
  expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
  expect((await service.reconcile(cmd.walletId)).storedBalance.amount).toBe(
    "20.00",
  );
});
test("a locked wallet does not block a different wallet", async () => {
  const a = await fixture();
  const b = await fixture();
  let release!: () => void;
  let locked!: () => void;
  const ready = new Promise<void>((r) => (locked = r));
  const barrier = new Promise<void>((r) => (release = r));
  const holding = db.transaction(async (em) => {
    await db.lockedWallet(em, a.walletId);
    locked();
    await barrier;
  });
  await ready;
  try {
    expect((await service.process(b, randomUUID())).status).toBe("PROCESSED");
  } finally {
    release();
    await holding;
  }
  expect((await service.reconcile(b.walletId)).consistent).toBe(true);
});
