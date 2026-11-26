import { configuration } from "../src/infrastructure/config";
import { SqsTransport } from "../src/infrastructure/sqs";
const transport = new SqsTransport(configuration());
try {
  await transport.initialize();
  process.stdout.write("Queues initialized\n");
} finally {
  transport.close();
}
