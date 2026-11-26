import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Message } from "@aws-sdk/client-sqs";
import { Database, sqlState } from "./database";
import { SqsTransport, QUEUES } from "./sqs";
import { Telemetry, logger } from "./telemetry";
import { WageringService } from "../application/wagering-service";
import { AppError } from "../domain/errors";
import { OutboxMessage } from "../domain/events";
import { idempotencyKey, parseCommand } from "../application/contracts";
const envelopeSchema = z.strictObject({
  messageId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\x00-\x1F\x7F]+$/),
  type: z.literal("WagerTransactionRequested"),
  occurredAt: z.iso.datetime(),
  data: z.record(z.string(), z.unknown()),
});
// Preserve the batch lifetime after a member fails, including during shutdown.
async function drainBatch(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}
export class OutboxPublisher {
  constructor(
    private readonly db: Database,
    private readonly transport: SqsTransport,
    private readonly metrics: Telemetry,
  ) {}
  async publishBatch(): Promise<number> {
    const token = randomUUID();
    const rows = await this.db.transaction((em) =>
      em.execute<
        {
          id: string;
          payload: object;
          aggregate_id: string;
          attempts: number;
          next_attempt_at: Date;
        }[]
      >(
        "WITH due AS (SELECT id FROM outbox_messages WHERE published_at IS NULL AND next_attempt_at <= now() AND (leased_until IS NULL OR leased_until < now()) ORDER BY next_attempt_at LIMIT 20 FOR UPDATE SKIP LOCKED) UPDATE outbox_messages o SET lease_token = ?, leased_until = now() + interval '30 seconds', attempts = attempts + 1 FROM due WHERE o.id = due.id RETURNING o.id,o.payload,o.aggregate_id,o.attempts,o.next_attempt_at",
        [token],
      ),
    );
    await drainBatch(
      rows.map(async (row) => {
        try {
          await this.transport.send(
            QUEUES.events,
            JSON.stringify(row.payload),
            row.aggregate_id,
            row.id,
          );
          await this.db.rows(
            "UPDATE outbox_messages SET published_at = now(), lease_token = NULL, leased_until = NULL WHERE id = ? AND lease_token = ?",
            [row.id, token],
          );
        } catch {
          const message = OutboxMessage.rehydrate(
            row.payload,
            row.attempts - 1,
            new Date(row.next_attempt_at),
          );
          await this.db.rows(
            "UPDATE outbox_messages SET next_attempt_at = ?, lease_token = NULL, leased_until = NULL WHERE id = ? AND lease_token = ?",
            [message.scheduleRetry(new Date()), row.id, token],
          );
          this.metrics.retries.inc({ component: "outbox" });
          logger.warn(
            { eventId: row.id, attempts: row.attempts },
            "Outbox publication deferred",
          );
        }
      }),
    );
    const lag = await this.db.rows<{ lag: string }>(
      "SELECT coalesce(extract(epoch FROM now() - min(occurred_at)),0)::text AS lag FROM outbox_messages WHERE published_at IS NULL",
    );
    this.metrics.lag.set(Number(lag[0]?.lag ?? 0));
    return rows.length;
  }
}
export class QueueConsumer {
  constructor(
    private readonly service: WageringService,
    private readonly transport: SqsTransport,
    private readonly metrics: Telemetry,
  ) {}
  async handle(message: Message): Promise<void> {
    if (!message.ReceiptHandle) throw new Error("MISSING_RECEIPT_HANDLE");
    const receipt = message.ReceiptHandle;
    const stop = this.metrics.latency.startTimer();
    try {
      if (!message.Body || Buffer.byteLength(message.Body) > 16_384)
        throw new AppError("INVALID_MESSAGE", 400);
      const envelope = envelopeSchema.parse(JSON.parse(message.Body));
      const { idempotencyKey: key, ...data } = envelope.data;
      const command = parseCommand(data);
      const result = await this.service.process(command, idempotencyKey(key), {
        correlationId: envelope.messageId,
        inbox: {
          consumerName: "wager-transactions",
          messageId: envelope.messageId,
        },
      });
      if (!result.idempotentReplay)
        this.metrics.transactions.inc({ status: result.status });
      if (result.idempotentReplay) this.metrics.duplicates.inc();
      logger.info(
        {
          correlationId: envelope.messageId,
          messageId: envelope.messageId,
          transactionId: result.transactionId,
          walletId: command.walletId,
          providerId: command.providerId,
          status: result.status,
        },
        "Queue transaction committed",
      );
      await this.transport.ack(receipt);
    } catch (error) {
      const attempts = Number(
        message.Attributes?.ApproximateReceiveCount ?? "1",
      );
      const permanent =
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        (error instanceof AppError && error.httpStatus < 500);
      if (["55P03", "40P01", "40001"].includes(sqlState(error) ?? ""))
        this.metrics.lockConflicts.inc();
      if (permanent || attempts >= this.transport.config.maxAttempts) {
        // Delete only after confirmed DLQ publication. Redelivery is safe if either call fails.
        await this.transport.send(
          QUEUES.dlq,
          message.Body ?? "{}",
          "failed",
          message.MessageId ?? randomUUID(),
        );
        await this.transport.ack(receipt);
        this.metrics.dlq.inc();
        logger.warn(
          { messageId: message.MessageId, attempts },
          "Message moved to DLQ",
        );
      } else {
        await this.transport.visibility(
          receipt,
          Math.min(300, 2 ** Math.min(attempts, 8)),
        );
        this.metrics.retries.inc({ component: "sqs" });
        logger.warn(
          { messageId: message.MessageId, attempts },
          "Message retry scheduled",
        );
      }
    } finally {
      stop();
    }
  }
}
export class Workers {
  private stopped = false;
  private readonly abort = new AbortController();
  private tasks: Promise<void>[] = [];
  private readonly receipts = new Set<string>();
  readonly publisher: OutboxPublisher;
  readonly consumer: QueueConsumer;
  constructor(
    private readonly service: WageringService,
    private readonly transport: SqsTransport,
    private readonly metrics: Telemetry,
  ) {
    this.publisher = new OutboxPublisher(service.db, transport, metrics);
    this.consumer = new QueueConsumer(service, transport, metrics);
  }
  start(): void {
    this.tasks = [
      this.loop(async () => {
        const messages = await this.transport.receive(
          QUEUES.commands,
          this.abort.signal,
        );
        await drainBatch(
          messages.map(async (message) => {
            const receipt = message.ReceiptHandle;
            if (receipt) this.receipts.add(receipt);
            const heartbeat = setInterval(() => {
              if (receipt)
                void this.transport
                  .visibility(receipt, this.transport.config.visibilitySeconds)
                  .catch(() =>
                    logger.warn(
                      { messageId: message.MessageId },
                      "Visibility renewal failed",
                    ),
                  );
            }, this.transport.config.visibilitySeconds * 500);
            try {
              await this.consumer.handle(message);
            } finally {
              clearInterval(heartbeat);
              if (receipt) this.receipts.delete(receipt);
            }
          }),
        );
      }, 50),
      this.loop(() => this.publisher.publishBatch(), 500),
      this.loop(async () => {
        const rows = await this.service.db.rows<{
          id: string;
          wallet_id: string;
          provider_id: string;
        }>(
          "SELECT id,wallet_id,provider_id FROM wager_transactions WHERE status = 'PENDING_REFERENCE' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 20",
        );
        for (const row of rows) {
          const result = await this.service.retryPending(row.id);
          this.metrics.retries.inc({ component: "reference" });
          if (result) {
            this.metrics.transactions.inc({ status: result.status });
            logger.info(
              {
                correlationId: row.id,
                transactionId: row.id,
                walletId: row.wallet_id,
                providerId: row.provider_id,
                status: result.status,
              },
              "Pending reference reprocessed",
            );
          }
        }
      }, 1000),
    ];
  }
  private async loop(
    work: () => Promise<unknown>,
    pause: number,
  ): Promise<void> {
    while (!this.stopped) {
      try {
        await work();
      } catch (error) {
        if (!this.stopped)
          logger.error(
            { sqlState: sqlState(error) },
            "Background operation failed; retrying",
          );
      }
      if (!this.stopped) await Bun.sleep(pause);
    }
  }
  async close(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.allSettled(this.tasks).then(() => true),
      new Promise<false>((resolve) => {
        deadline = setTimeout(() => resolve(false), 15_000);
      }),
    ]);
    if (deadline) clearTimeout(deadline);
    if (!drained)
      await Promise.allSettled(
        [...this.receipts].map((receipt) =>
          this.transport.visibility(receipt, 0),
        ),
      );
  }
}
