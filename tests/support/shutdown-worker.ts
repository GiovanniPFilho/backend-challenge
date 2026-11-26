import { testDatabase } from "./database";
import { testTransport } from "./messaging";
import { WageringService } from "../../src/application/wagering-service";
import { Workers } from "../../src/infrastructure/workers";
import { Telemetry } from "../../src/infrastructure/telemetry";
const db = await testDatabase();
const transport = testTransport();
const workers = new Workers(
  new WageringService(db),
  transport,
  new Telemetry(),
);
workers.start();
process.on("SIGTERM", async () => {
  await workers.close();
  transport.close();
  await db.close();
  process.stdout.write("STOPPED\n");
  process.exit(0);
});
process.stdout.write("READY\n");
await Bun.sleep(60000);
