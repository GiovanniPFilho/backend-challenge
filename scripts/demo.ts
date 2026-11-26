import { randomUUID } from "node:crypto";
import { configuration } from "../src/infrastructure/config";
import { Database } from "../src/infrastructure/database";
import { SqsTransport, QUEUES } from "../src/infrastructure/sqs";
const config = configuration();
const api = process.env.API_URL ?? "http://127.0.0.1:3000";
const identity = new URL(config.jwksUrl).origin;
if (
  ![api, identity].every((value) =>
    ["localhost", "127.0.0.1", "keycloak", "api", "api-2", "api-3"].includes(
      new URL(value).hostname,
    ),
  )
)
  throw new Error(
    "Public demo credentials may only be used with local demo hosts",
  );
async function token(client: string): Promise<string> {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await fetch(
        identity + "/realms/wagering/protocol/openid-connect/token",
        {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: client,
            client_secret: "local-" + client + "-secret",
          }),
          signal: AbortSignal.timeout(3000),
        },
      );
      if (response.ok)
        return ((await response.json()) as { access_token: string })
          .access_token;
    } catch {
      if (attempt === 119)
        throw new Error("Local identity provider unavailable");
    }
    await Bun.sleep(500);
  }
  throw new Error("Local identity provider did not become ready");
}
async function request(
  path: string,
  bearer: string,
  body?: object,
  key?: string,
): Promise<Response> {
  const send = () =>
    fetch(api + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + bearer,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  let response = await send();
  if (response.status === 429) {
    const delay = Number(response.headers.get("Retry-After"));
    if (Number.isInteger(delay) && delay > 0 && delay <= 60) {
      await response.body?.cancel();
      await Bun.sleep(delay * 1000);
      response = await send();
    }
  }
  return response;
}
const operator = await token("operator");
const provider = await token("provider-a");
const playerId = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1";
const created = await request("/wallets", operator, {
  playerId,
  initialBalance: { amount: "100.00", currency: "BRL" },
});
let walletId: string;
if (created.status === 409) {
  const db = await Database.connect(config.databaseUrl);
  try {
    const row = (
      await db.rows<{ id: string }>(
        "SELECT id FROM wallets WHERE player_id = ? AND currency = ?",
        [playerId, "BRL"],
      )
    )[0];
    if (!row) throw new Error("Demo wallet missing");
    walletId = row.id;
  } finally {
    await db.close();
  }
} else {
  if (!created.ok)
    throw new Error("Opening wallet failed with HTTP " + created.status);
  walletId = ((await created.json()) as { id: string }).id;
}
const externalTransactionId = randomUUID();
const key = "provider-a:" + externalTransactionId;
const command = {
  providerId: "provider-a",
  externalTransactionId,
  playerId,
  walletId,
  roundId: "demo-round",
  gameId: "demo-game",
  kind: process.argv.includes("--queue") ? "WIN" : "BET",
  money: { amount: "25.00", currency: "BRL" },
};
let original: object;
if (process.argv.includes("--queue")) {
  const sqs = new SqsTransport(config);
  try {
    await sqs.send(
      QUEUES.commands,
      JSON.stringify({
        messageId: randomUUID(),
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: { ...command, idempotencyKey: key },
      }),
      walletId,
      randomUUID(),
    );
  } finally {
    sqs.close();
  }
  let result: object | undefined;
  for (let i = 0; i < 60; i++) {
    const response = await request(
      "/providers/provider-a/wagering/transactions/" + externalTransactionId,
      provider,
    );
    if (response.ok) {
      result = (await response.json()) as object;
      break;
    }
    await Bun.sleep(500);
  }
  if (!result) throw new Error("Queue operation did not complete");
  original = result;
} else {
  const response = await request(
    "/wagering/transactions",
    provider,
    command,
    key,
  );
  if (![200, 422].includes(response.status))
    throw new Error("Transaction failed with HTTP " + response.status);
  original = (await response.json()) as object;
}
const replayResponse = await request(
  "/wagering/transactions",
  provider,
  command,
  key,
);
if (!replayResponse.ok && replayResponse.status !== 422)
  throw new Error("Replay failed with HTTP " + replayResponse.status);
const replay = await replayResponse.json();
const reconciliation = await request(
  "/wallets/" + walletId + "/reconciliation",
  operator,
  {},
);
if (!reconciliation.ok)
  throw new Error("Reconciliation failed with HTTP " + reconciliation.status);
process.stdout.write(
  JSON.stringify(
    {
      walletId,
      original,
      replay,
      reconciliation: await reconciliation.json(),
    },
    null,
    2,
  ) + "\n",
);
