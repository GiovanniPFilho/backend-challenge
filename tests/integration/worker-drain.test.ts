import { test, expect, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../support/database";
import { testTransport, until } from "../support/messaging";
import { WageringService } from "../../src/application/wagering-service";
import { OutboxPublisher, Workers } from "../../src/infrastructure/workers";
import { Telemetry } from "../../src/infrastructure/telemetry";

test("publisher waits for the rest of a batch when one retry update fails", async () => {
  const db = await testDatabase();
  const transport = testTransport();
  const service = new WageringService(db);
  const wallet = await service.openWallet({
    playerId: randomUUID(),
    initialBalance: { amount: "1.00", currency: "BRL" },
  });
  await service.process(
    {
      providerId: "drain",
      externalTransactionId: randomUUID(),
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: "r",
      gameId: "g",
      kind: "BET",
      money: { amount: "1.00", currency: "BRL" },
    },
    randomUUID(),
  );
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sends = 0;
  let settled = false;
  const send = spyOn(transport, "send").mockImplementation(async () => {
    if (++sends === 1) throw new Error("SEND_FAILED");
    await blocked;
  });
  const originalRows = db.rows.bind(db);
  const rows = spyOn(db, "rows").mockImplementation(async (sql, params) => {
    if (sql.startsWith("UPDATE outbox_messages SET next_attempt_at"))
      throw new Error("RETRY_UPDATE_FAILED");
    return originalRows(sql, params);
  });
  const pending = new OutboxPublisher(db, transport, new Telemetry())
    .publishBatch()
    .then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  try {
    await until(async () => (sends >= 2 ? true : undefined));
    await Bun.sleep(50);
    expect(settled).toBe(false);
  } finally {
    release();
    await pending;
    rows.mockRestore();
    send.mockRestore();
    transport.close();
    await db.close();
  }
});

test("consumer shutdown waits for another in-flight handler after a batch rejection", async () => {
  const db = await testDatabase();
  const transport = testTransport();
  const workers = new Workers(
    new WageringService(db),
    transport,
    new Telemetry(),
  );
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const receive = spyOn(transport, "receive").mockImplementation(async () =>
    ++calls === 1
      ? [
          { MessageId: "reject", ReceiptHandle: "reject" },
          { MessageId: "blocked", ReceiptHandle: "blocked" },
        ]
      : [],
  );
  const handle = spyOn(workers.consumer, "handle").mockImplementation(
    async (message) => {
      if (message.MessageId === "reject") throw new Error("ACK_FAILED");
      await blocked;
    },
  );
  const publish = spyOn(workers.publisher, "publishBatch").mockResolvedValue(0);
  workers.start();
  let closed = false;
  await until(async () => (handle.mock.calls.length === 2 ? true : undefined));
  // Let the failed batch reach the loop boundary before requesting shutdown.
  await Bun.sleep(1100);
  const closing = workers.close().then(() => {
    closed = true;
  });
  try {
    await Bun.sleep(1100);
    expect(closed).toBe(false);
  } finally {
    release();
    await closing;
    receive.mockRestore();
    handle.mockRestore();
    publish.mockRestore();
    transport.close();
    await db.close();
  }
});
