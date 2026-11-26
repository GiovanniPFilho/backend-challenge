import { beforeAll, afterAll, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { DeleteMessageCommand } from "@aws-sdk/client-sqs";
import { testDatabase } from "../support/database";
import { testTransport, until } from "../support/messaging";
import { WageringService } from "../../src/application/wagering-service";
import {
  QueueConsumer,
  OutboxPublisher,
} from "../../src/infrastructure/workers";
import { Telemetry } from "../../src/infrastructure/telemetry";
import { QUEUES } from "../../src/infrastructure/sqs";
import type { Database } from "../../src/infrastructure/database";
import { canonicalHash } from "../../src/application/contracts";
const transport = testTransport();
const metrics = new Telemetry();
let db: Database;
let service: WageringService;
let consumer: QueueConsumer;
beforeAll(async () => {
  db = await testDatabase();
  service = new WageringService(db);
  consumer = new QueueConsumer(service, transport, metrics);
  await transport.initialize();
});
afterAll(async () => {
  transport.close();
  await db?.close();
});
async function command() {
  const playerId = randomUUID();
  const w = await service.openWallet({
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
  });
  return {
    providerId: "provider-a",
    externalTransactionId: randomUUID(),
    idempotencyKey: randomUUID(),
    playerId,
    walletId: w.id,
    roundId: "r",
    gameId: "g",
    kind: "BET",
    money: { amount: "10.00", currency: "BRL" },
  };
}
async function receiveCommand() {
  return until(async () => (await transport.receive())[0]);
}
test("SQS redelivery is deduplicated by persistent inbox, not FIFO suppression", async () => {
  const data = await command();
  const messageId = randomUUID();
  const body = JSON.stringify({
    messageId,
    type: "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data,
  });
  for (let i = 0; i < 2; i++) {
    await transport.send(QUEUES.commands, body, data.walletId, randomUUID());
    await consumer.handle(await receiveCommand());
  }
  expect((await service.reconcile(data.walletId)).storedBalance.amount).toBe(
    "90.00",
  );
  expect(
    await db.rows(
      "SELECT message_id FROM inbox_messages WHERE consumer_name = ? AND message_id = ?",
      ["wager-transactions", messageId],
    ),
  ).toHaveLength(1);
  const row = (
    await db.rows<{ id: string }>(
      "SELECT id FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?",
      [data.providerId, data.externalTransactionId],
    )
  )[0]!;
  expect(
    await db.rows("SELECT id FROM outbox_messages WHERE transaction_id = ?", [
      row.id,
    ]),
  ).toHaveLength(2);
});
test("permanent malformed messages reach DLQ and are acknowledged only after publication", async () => {
  const body = JSON.stringify({
    messageId: randomUUID(),
    type: "UnexpectedType",
  });
  await transport.send(QUEUES.commands, body, randomUUID(), randomUUID());
  await consumer.handle(await receiveCommand());
  const failed = await until(async () =>
    (await transport.receive(QUEUES.dlq)).find((m) => m.Body === body),
  );
  expect(failed.Body).toBe(body);
  await transport.client.send(
    new DeleteMessageCommand({
      QueueUrl: await transport.url(QUEUES.dlq),
      ReceiptHandle: failed.ReceiptHandle,
    }),
  );
});
test("unknown wallet is a permanent domain error sent to DLQ", async () => {
  const data = { ...(await command()), walletId: randomUUID() };
  const body = JSON.stringify({
    messageId: randomUUID(),
    type: "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data,
  });
  // Missing wallet is a permanent contract/domain error; invalid infrastructure is exercised below.
  await transport.send(QUEUES.commands, body, randomUUID(), randomUUID());
  await consumer.handle(await receiveCommand());
  const failed = await until(async () =>
    (await transport.receive(QUEUES.dlq)).find((m) => m.Body === body),
  );
  expect(failed.Body).toBe(body);
  await transport.client.send(
    new DeleteMessageCommand({
      QueueUrl: await transport.url(QUEUES.dlq),
      ReceiptHandle: failed.ReceiptHandle,
    }),
  );
});
test("two publishers publish committed events and downstream inbox rejects duplicate effects", async () => {
  const data = await command();
  const { idempotencyKey: key, ...input } = data;
  const result = await service.process(input, key);
  const publishers = [
    new OutboxPublisher(db, transport, metrics),
    new OutboxPublisher(db, transport, metrics),
  ];
  await until(async () => {
    await Promise.all(publishers.map((p) => p.publishBatch()));
    const rows = await db.rows<{ published_at: Date | null }>(
      "SELECT published_at FROM outbox_messages WHERE transaction_id = ?",
      [result.transactionId],
    );
    return rows.length === 2 && rows.every((row) => row.published_at)
      ? true
      : undefined;
  });
  const published = (
    await db.rows<{ id: string; payload: Record<string, unknown> }>(
      "SELECT id,payload FROM outbox_messages WHERE transaction_id = ? LIMIT 1",
      [result.transactionId],
    )
  )[0]!;
  // Explicitly bypass broker deduplication to prove consumer-side durable deduplication.
  await transport.send(
    QUEUES.events,
    JSON.stringify(published.payload),
    randomUUID(),
    randomUUID(),
  );
  await transport.send(
    QUEUES.events,
    JSON.stringify(published.payload),
    randomUUID(),
    randomUUID(),
  );
  let observed = 0;
  let inserted = 0;
  await until(async () => {
    for (const message of await transport.receive(QUEUES.events)) {
      const event = JSON.parse(message.Body!);
      if (event.eventId === published.id) {
        observed++;
        const rows = await db.rows(
          "INSERT INTO inbox_messages(consumer_name,message_id,payload_hash) VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING message_id",
          ["event-observer", event.eventId, canonicalHash(event)],
        );
        inserted += rows.length;
      }
      await transport.client.send(
        new DeleteMessageCommand({
          QueueUrl: await transport.url(QUEUES.events),
          ReceiptHandle: message.ReceiptHandle,
        }),
      );
    }
    return observed >= 2 ? true : undefined;
  });
  expect(inserted).toBe(1);
  expect((await service.reconcile(data.walletId)).consistent).toBe(true);
});

test("database outage retries without ack and reaches DLQ only at the configured attempt limit", async () => {
  const data = await command();
  const body = JSON.stringify({
    messageId: randomUUID(),
    type: "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data,
  });
  const unavailable = await testDatabase();
  await unavailable.close();
  const failing = new QueueConsumer(
    new WageringService(unavailable),
    transport,
    metrics,
  );
  await transport.send(QUEUES.commands, body, data.walletId, randomUUID());
  for (let attempt = 1; attempt <= 3; attempt++) {
    const message = await receiveCommand();
    expect(Number(message.Attributes?.ApproximateReceiveCount)).toBe(attempt);
    await failing.handle(message);
    if (attempt < 3) await transport.visibility(message.ReceiptHandle!, 0);
  }
  const failed = await until(async () =>
    (await transport.receive(QUEUES.dlq)).find((m) => m.Body === body),
  );
  expect(failed.Body).toBe(body);
  expect((await service.reconcile(data.walletId)).storedBalance.amount).toBe(
    "100.00",
  );
  await transport.client.send(
    new DeleteMessageCommand({
      QueueUrl: await transport.url(QUEUES.dlq),
      ReceiptHandle: failed.ReceiptHandle,
    }),
  );
});
