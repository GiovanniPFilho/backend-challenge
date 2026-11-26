import { beforeAll, afterAll, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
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
const transport = testTransport();
let db: Database;
let service: WageringService;
beforeAll(async () => {
  db = await testDatabase();
  service = new WageringService(db);
  await transport.initialize();
});
afterAll(async () => {
  transport.close();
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
async function marker(
  stream: ReadableStream<Uint8Array>,
  expected: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reading = (async () => {
    const reader = stream.getReader();
    let text = "";
    try {
      while (!text.includes(expected)) {
        const chunk = await reader.read();
        if (chunk.done)
          throw new Error("Fixture exited before checkpoint: " + text);
        text += new TextDecoder().decode(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
  })();
  try {
    await Promise.race([
      reading,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Fixture checkpoint timeout")),
          20000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function child(script: string, args: string[] = []) {
  return Bun.spawn([process.execPath, script, ...args], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
}
test("killed consumer after commit before ack is redelivered safely after process restart", async () => {
  const command = await fixture();
  const body = JSON.stringify({
    messageId: randomUUID(),
    type: "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data: { ...command, idempotencyKey: randomUUID() },
  });
  await transport.send(QUEUES.commands, body, command.walletId, randomUUID());
  const proc = child("tests/support/crash-consumer.ts");
  try {
    await marker(proc.stdout, "COMMITTED");
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
  const redelivered = await until(
    async () => (await transport.receive())[0],
    20000,
  );
  await new QueueConsumer(service, transport, new Telemetry()).handle(
    redelivered,
  );
  expect((await service.reconcile(command.walletId)).storedBalance.amount).toBe(
    "90.00",
  );
  expect(
    await db.rows("SELECT id FROM wallet_ledger_entries WHERE wallet_id = ?", [
      command.walletId,
    ]),
  ).toHaveLength(2);
});
test("publisher killed after sending is recovered by another instance after lease expiry", async () => {
  const command = await fixture();
  const result = await service.process(command, randomUUID());
  const proc = child("tests/support/crash-publisher.ts", [
    result.transactionId,
  ]);
  try {
    await marker(proc.stdout, "PUBLISHED");
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
  await db.rows(
    "UPDATE outbox_messages SET leased_until = now() - interval '1 second' WHERE transaction_id = ? AND published_at IS NULL",
    [result.transactionId],
  );
  const publisher = new OutboxPublisher(db, transport, new Telemetry());
  await until(async () => {
    await publisher.publishBatch();
    const rows = await db.rows<{ published_at: Date | null }>(
      "SELECT published_at FROM outbox_messages WHERE transaction_id = ?",
      [result.transactionId],
    );
    return rows.every((r) => r.published_at) ? true : undefined;
  });
  expect((await service.reconcile(command.walletId)).consistent).toBe(true);
});
test("SIGTERM drains workers and closes the process cleanly", async () => {
  const proc = child("tests/support/shutdown-worker.ts");
  try {
    await marker(proc.stdout, "READY");
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
});
