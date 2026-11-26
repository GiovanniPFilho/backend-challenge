import { testDatabase } from "./database";
import { messagingConfig } from "./messaging";
import { SqsTransport } from "../../src/infrastructure/sqs";
import { OutboxPublisher } from "../../src/infrastructure/workers";
import { Telemetry } from "../../src/infrastructure/telemetry";
class CrashAfterSend extends SqsTransport {
  override async send(
    queue: string,
    body: string,
    group: string,
    dedup: string,
  ): Promise<void> {
    await super.send(queue, body, group, dedup);
    if (JSON.parse(body).data.transactionId === process.argv[2]) {
      process.stdout.write("PUBLISHED\n");
      await Bun.sleep(60000);
      throw new Error("Expected termination");
    }
  }
}
const db = await testDatabase();
const transport = new CrashAfterSend(messagingConfig());
const publisher = new OutboxPublisher(db, transport, new Telemetry());
for (;;) {
  await publisher.publishBatch();
  await Bun.sleep(10);
}
