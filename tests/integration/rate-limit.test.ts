import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { RateLimiter } from "../../src/infrastructure/security";
import type { Actor } from "../../src/application/identity";
const url = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";
test("three instances share provider quota even with different authenticated subjects", async () => {
  const limiters = Array.from(
    { length: 3 },
    () => new RateLimiter(url, 100, 2),
  );
  try {
    await Promise.all(limiters.map((l) => l.connect()));
    const time = await limiters[0]!.redis.time();
    if (Number(time[0]) % 60 >= 58) await Bun.sleep(2100);
    const providerId = randomUUID();
    const actor: Actor = {
      subject: "a",
      providerId,
      roles: ["provider"],
      playerIds: [],
    };
    await limiters[0]!.consume(actor, "transaction");
    await limiters[1]!.consume({ ...actor, subject: "b" }, "transaction");
    await expect(
      limiters[2]!.consume({ ...actor, subject: "c" }, "transaction"),
    ).rejects.toMatchObject({ httpStatus: 429, code: "RATE_LIMIT_EXCEEDED" });
    await limiters[2]!.consume(
      { ...actor, providerId: randomUUID() },
      "transaction",
    );
  } finally {
    await Promise.all(limiters.map((l) => l.close()));
  }
});
test("Redis outage refuses admission rather than switching to independent local counters", async () => {
  const limiter = new RateLimiter(url);
  await limiter.connect();
  await limiter.close();
  await expect(
    limiter.consume(
      { subject: randomUUID(), roles: ["operator"], playerIds: [] },
      "create",
    ),
  ).rejects.toMatchObject({ httpStatus: 503 });
});
