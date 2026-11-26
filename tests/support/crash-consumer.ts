import { testDatabase } from "./database";
import { testTransport } from "./messaging";
import { WageringService } from "../../src/application/wagering-service";
const db = await testDatabase();
const transport = testTransport();
for (;;) {
  const message = (await transport.receive())[0];
  if (!message) continue;
  const envelope = JSON.parse(message.Body!);
  const { idempotencyKey, ...command } = envelope.data;
  await new WageringService(db).process(command, idempotencyKey, {
    inbox: {
      consumerName: "wager-transactions",
      messageId: envelope.messageId,
    },
  });
  process.stdout.write("COMMITTED\n");
  await Bun.sleep(60000); // Parent kills this process before DeleteMessage.
  throw new Error("Expected parent to terminate the crash fixture");
}
