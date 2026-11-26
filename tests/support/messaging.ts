import { randomUUID } from "node:crypto";
import { configuration } from "../../src/infrastructure/config";
import { SqsTransport } from "../../src/infrastructure/sqs";
export function messagingConfig() {
  const account =
    process.env.TEST_SQS_ACCOUNT ??
    (
      BigInt("0x" + randomUUID().replaceAll("-", "").slice(0, 12)) %
      1000000000000n
    )
      .toString()
      .padStart(12, "0");
  process.env.TEST_SQS_ACCOUNT = account;
  return configuration({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    AUTH_MODE: "demo",
    RUN_WORKERS: "false",
    NODE_ENV: "test",
    SQS_ENDPOINT: process.env.TEST_SQS_ENDPOINT ?? "http://127.0.0.1:4566",
    AWS_ACCESS_KEY_ID: account,
    AWS_SECRET_ACCESS_KEY: "test-only",
    SQS_MAX_ATTEMPTS: "3",
    SQS_VISIBILITY_SECONDS: "10",
  });
}
export function testTransport(): SqsTransport {
  return new SqsTransport(messagingConfig());
}
export async function until<T>(
  read: () => Promise<T | undefined>,
  timeout = 20000,
): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for expected observable state");
}
