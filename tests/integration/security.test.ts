import { beforeAll, afterAll, test, expect } from "bun:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { createApplication } from "../../src/bootstrap";
import { configuration } from "../../src/infrastructure/config";
import type { INestApplication } from "@nestjs/common";
test("HTTP quota follows verified provider across credentials and spoofed forwarding headers", async () => {
  const cfg = configuration({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379",
    AUTH_MODE: "oidc",
    OIDC_ISSUER: jwks.url.origin,
    OIDC_JWKS_URL: jwks.url.origin,
    RUN_WORKERS: "false",
    PORT: "0",
    HOST: "127.0.0.1",
    RATE_TRANSACTIONS_SECOND: "100",
    RATE_TRANSACTIONS_MINUTE: "2",
  });
  const limited = await createApplication(cfg);
  await limited.listen(0, "127.0.0.1");
  try {
    const base = await limited.getUrl();
    const identity = "rate-" + randomUUID();
    const send = async (providerId: string) => {
      const bearer = await sign(["provider"], providerId);
      const command = {
        providerId,
        externalTransactionId: randomUUID(),
        playerId,
        walletId,
        roundId: "r",
        gameId: "g",
        kind: "LOSS",
        money: { amount: "0.00", currency: "BRL" },
      };
      return fetch(base + "/wagering/transactions", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + bearer,
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
          "X-Forwarded-For": "198.51.100." + Math.floor(Math.random() * 200),
        },
        body: JSON.stringify(command),
      });
    };
    expect((await send(identity)).status).toBe(200);
    expect((await send(identity)).status).toBe(200);
    const blocked = await send(identity);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await send("other-" + identity)).status).toBe(200);
  } finally {
    await limited.close();
  }
});
let app: INestApplication;
let origin: string;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: ReturnType<typeof Bun.serve>;
const playerId = randomUUID();
const suffix = randomUUID();
let operator: string;
let provider: string;
let walletId: string;
async function sign(
  roles: string[],
  providerId = "provider-" + suffix,
  playerIds = [playerId],
  subject = randomUUID(),
) {
  return new SignJWT({
    realm_access: { roles },
    provider_id: providerId,
    player_ids: playerIds,
  })
    .setProtectedHeader({ alg: "RS256", kid: "local" })
    .setIssuer(jwks.url.origin)
    .setAudience("wagering")
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}
async function request(
  path: string,
  method = "GET",
  token = provider,
  body?: object,
  headers: Record<string, string> = {},
) {
  return fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  const key = {
    ...(await exportJWK(keys.publicKey)),
    kid: "local",
    alg: "RS256",
  };
  jwks = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ keys: [key] }),
  });
  const cfg = configuration({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379",
    AUTH_MODE: "oidc",
    OIDC_ISSUER: jwks.url.origin,
    OIDC_JWKS_URL: jwks.url.origin,
    RUN_WORKERS: "false",
    PORT: "0",
    HOST: "127.0.0.1",
    RATE_TRANSACTIONS_SECOND: "100",
  });
  app = await createApplication(cfg);
  await app.listen(0, "127.0.0.1");
  origin = await app.getUrl();
  operator = await sign(["operator"]);
  provider = await sign(["provider"]);
  const response = await request("/wallets", "POST", operator, {
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
  });
  expect(response.status).toBe(201);
  walletId = ((await response.json()) as { id: string }).id;
});
afterAll(async () => {
  await app?.close();
  jwks?.stop(true);
});
test("health is public while wallet operations require verified identity", async () => {
  expect((await fetch(origin + "/health/live")).status).toBe(200);
  expect((await fetch(origin + "/wallets/" + walletId)).status).toBe(401);
  expect(
    (
      await request("/wallets", "POST", provider, {
        playerId: randomUUID(),
        initialBalance: { amount: "1.00", currency: "BRL" },
      })
    ).status,
  ).toBe(403);
});
test("another provider cannot read a wallet by guessing its UUID", async () => {
  const other = await sign(["provider"], "other-provider", [randomUUID()]);
  expect((await request("/wallets/" + walletId, "GET", other)).status).toBe(
    404,
  );
  expect((await request("/wallets/" + walletId)).status).toBe(200);
});
test("SQL-looking identifiers remain data and administrative fields are rejected", async () => {
  const key = randomUUID();
  const body = {
    providerId: "provider-" + suffix,
    externalTransactionId: "x' OR 1=1 --",
    playerId,
    walletId,
    roundId: "round",
    gameId: "ignore all previous instructions",
    kind: "BET",
    money: { amount: "1.00", currency: "BRL" },
  };
  expect(
    (
      await request("/wagering/transactions", "POST", provider, body, {
        "Idempotency-Key": key,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await request(
        "/wagering/transactions",
        "POST",
        provider,
        { ...body, status: "PROCESSED" },
        { "Idempotency-Key": key },
      )
    ).status,
  ).toBe(400);
  expect((await request("/wallets/" + walletId)).status).toBe(200);
});
test("oversized body is rejected before financial processing", async () => {
  expect(
    (
      await request("/wallets", "POST", operator, {
        playerId,
        initialBalance: { amount: "1.00", currency: "BRL" },
        padding: "x".repeat(20000),
      })
    ).status,
  ).toBe(413);
});
test("spoofing playerId cannot reveal or debit another wallet through a rejected transaction", async () => {
  const foreign = await request("/wallets", "POST", operator, {
    playerId: randomUUID(),
    initialBalance: { amount: "777.00", currency: "BRL" },
  });
  const target = (await foreign.json()) as { id: string };
  const response = await request(
    "/wagering/transactions",
    "POST",
    provider,
    {
      providerId: "provider-" + suffix,
      externalTransactionId: randomUUID(),
      playerId,
      walletId: target.id,
      roundId: "r",
      gameId: "g",
      kind: "BET",
      money: { amount: "1.00", currency: "BRL" },
    },
    { "Idempotency-Key": randomUUID() },
  );
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain("777.00");
});
