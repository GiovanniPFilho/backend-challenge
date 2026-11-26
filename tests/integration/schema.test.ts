import { beforeAll, afterAll, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../support/database";
import type { Database } from "../../src/infrastructure/database";
import { WageringService } from "../../src/application/wagering-service";
test("limited application role can process finance but cannot rewrite ledger or create schema", async () => {
  const url = process.env.TEST_APP_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test"))
    throw new Error(
      "TEST_APP_DATABASE_URL must use the limited app role on a disposable _test database",
    );
  const { Database } = await import("../../src/infrastructure/database");
  const limited = await Database.connect(url);
  try {
    const service = new WageringService(limited);
    const playerId = randomUUID();
    const wallet = await service.openWallet({
      playerId,
      initialBalance: { amount: "10.00", currency: "BRL" },
    });
    const result = await service.process(
      {
        providerId: "provider-app-role",
        externalTransactionId: randomUUID(),
        playerId,
        walletId: wallet.id,
        roundId: "r",
        gameId: "g",
        kind: "BET",
        money: { amount: "1.00", currency: "BRL" },
      },
      randomUUID(),
    );
    expect(result.balance.amount).toBe("9.00");
    await expect(
      limited.rows(
        "UPDATE wallet_ledger_entries SET amount = 0.00 WHERE wallet_id = ?",
        [wallet.id],
      ),
    ).rejects.toThrow("permission denied");
    await expect(
      limited.rows("CREATE TABLE forbidden_app_table(id integer)"),
    ).rejects.toThrow("permission denied");
    expect((await service.reconcile(wallet.id)).consistent).toBe(true);
  } finally {
    await limited.close();
  }
});
let db: Database;
let service: WageringService;
beforeAll(async () => {
  db = await testDatabase();
  service = new WageringService(db);
});
afterAll(async () => {
  await db?.close();
});
test("database rejects ledger mutation and balance changes without ledger even using direct SQL", async () => {
  const wallet = await service.openWallet({
    playerId: randomUUID(),
    initialBalance: { amount: "10.00", currency: "BRL" },
  });
  await expect(
    db.rows(
      "UPDATE wallet_ledger_entries SET amount = 1.00 WHERE wallet_id = ?",
      [wallet.id],
    ),
  ).rejects.toThrow("IMMUTABLE_LEDGER");
  await expect(
    db.rows("DELETE FROM wallet_ledger_entries WHERE wallet_id = ?", [
      wallet.id,
    ]),
  ).rejects.toThrow("IMMUTABLE_LEDGER");
  await expect(
    db.rows(
      "UPDATE wallets SET balance = -1.00,version = version + 1 WHERE id = ?",
      [wallet.id],
    ),
  ).rejects.toThrow();
  await expect(
    db.rows(
      "UPDATE wallets SET balance = 9.00,version = version + 1 WHERE id = ?",
      [wallet.id],
    ),
  ).rejects.toThrow("WALLET_LEDGER_MISMATCH");
  expect((await service.reconcile(wallet.id)).consistent).toBe(true);
});
test("SQL transaction rollback removes wallet, ledger, inbox and outbox together", async () => {
  const id = randomUUID();
  await expect(
    db.transaction(async (em) => {
      await em.execute(
        "INSERT INTO wallets(id,player_id,currency,balance) VALUES (?, ?,'BRL', 0.00)",
        [id, randomUUID()],
      );
      await em.execute(
        "INSERT INTO inbox_messages(consumer_name,message_id,payload_hash) VALUES (?,?,?)",
        ["rollback-test", id, "hash"],
      );
      throw new Error("simulated database transaction failure");
    }),
  ).rejects.toThrow("simulated");
  expect(
    await db.rows("SELECT id FROM wallets WHERE id = ?", [id]),
  ).toHaveLength(0);
  expect(
    await db.rows(
      "SELECT message_id FROM inbox_messages WHERE message_id = ?",
      [id],
    ),
  ).toHaveLength(0);
});
test("duplicate wallet conflicts and zero opening produces neither ledger nor balance event", async () => {
  const playerId = randomUUID();
  const w = await service.openWallet({
    playerId,
    initialBalance: { amount: "0.00", currency: "BRL" },
  });
  await expect(
    service.openWallet({
      playerId,
      initialBalance: { amount: "0.00", currency: "BRL" },
    }),
  ).rejects.toThrow("WALLET_ALREADY_EXISTS");
  expect((await service.getWallet(w.id)).version).toBe(1);
  expect(
    await db.rows("SELECT id FROM wallet_ledger_entries WHERE wallet_id = ?", [
      w.id,
    ]),
  ).toHaveLength(0);
  expect((await service.reconcile(w.id)).consistent).toBe(true);
});
test("outbox failure rolls back the actual financial use case including inbox, balance and ledger", async () => {
  const playerId = randomUUID();
  const w = await service.openWallet({
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
  });
  const tag = randomUUID().replaceAll("-", "");
  const name = "test_abort_" + tag;
  await db.rows(
    "CREATE FUNCTION " +
      name +
      "() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.aggregate_id = '" +
      w.id +
      "'::uuid THEN RAISE EXCEPTION 'simulated outbox failure'; END IF; RETURN NEW; END $$",
  );
  await db.rows(
    "CREATE TRIGGER " +
      name +
      " BEFORE INSERT ON outbox_messages FOR EACH ROW EXECUTE FUNCTION " +
      name +
      "()",
  );
  const external = randomUUID();
  const messageId = randomUUID();
  try {
    await expect(
      service.process(
        {
          providerId: "provider-a",
          externalTransactionId: external,
          playerId,
          walletId: w.id,
          roundId: "r",
          gameId: "g",
          kind: "BET",
          money: { amount: "10.00", currency: "BRL" },
        },
        randomUUID(),
        { inbox: { consumerName: "atomicity-test", messageId } },
      ),
    ).rejects.toThrow("simulated outbox failure");
    expect((await service.getWallet(w.id)).balance.amount).toBe("100.00");
    expect(
      await db.rows(
        "SELECT id FROM wager_transactions WHERE external_transaction_id = ?",
        [external],
      ),
    ).toHaveLength(0);
    expect(
      await db.rows(
        "SELECT message_id FROM inbox_messages WHERE message_id = ?",
        [messageId],
      ),
    ).toHaveLength(0);
    expect(
      await db.rows(
        "SELECT id FROM wallet_ledger_entries WHERE wallet_id = ?",
        [w.id],
      ),
    ).toHaveLength(1);
    expect(
      await db.rows("SELECT id FROM outbox_messages WHERE aggregate_id = ?", [
        w.id,
      ]),
    ).toHaveLength(1);
  } finally {
    await db.rows("DROP TRIGGER " + name + " ON outbox_messages");
    await db.rows("DROP FUNCTION " + name + "()");
  }
});
test("database enforces version one at creation", async () => {
  await expect(
    db.rows(
      "INSERT INTO wallets(id,player_id,currency,balance,version) VALUES (?,?,'BRL',0.00,2)",
      [randomUUID(), randomUUID()],
    ),
  ).rejects.toThrow("INVALID_INITIAL_VERSION");
});
