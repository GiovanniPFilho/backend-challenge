import { expect, test } from "bun:test";
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from "jose";
import { IdentityProvider } from "../../src/infrastructure/security";
import {
  authorizePlayer,
  requireOperator,
} from "../../src/application/identity";
const pair = await generateKeyPair("RS256");
const publicKey = await exportJWK(pair.publicKey);
const verifier = new IdentityProvider(
  {
    authMode: "oidc",
    issuer: "https://identity.example/realm",
    audience: "wagering",
    jwksUrl: "https://identity.example/jwks",
  },
  createLocalJWKSet({ keys: [{ ...publicKey, kid: "test", alg: "RS256" }] }),
);
const token = (audience = "wagering", provider = "provider-a") =>
  new SignJWT({
    provider_id: provider,
    player_ids: ["player-a"],
    realm_access: { roles: ["provider"] },
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer("https://identity.example/realm")
    .setAudience(audience)
    .setSubject("client-a")
    .setIssuedAt()
    .setExpirationTime("1m")
    .sign(pair.privateKey);
test("verified identity owns its quota and cannot impersonate another provider or player", async () => {
  const actor = await verifier.authenticate("Bearer " + (await token()));
  expect(actor.providerId).toBe("provider-a");
  authorizePlayer(actor, "player-a", "provider-a");
  expect(() => authorizePlayer(actor, "player-b", "provider-a")).toThrow(
    "RESOURCE_NOT_FOUND",
  );
  expect(() => authorizePlayer(actor, "player-a", "provider-b")).toThrow(
    "RESOURCE_NOT_FOUND",
  );
  expect(() => requireOperator(actor)).toThrow("FORBIDDEN");
});
test("rejects missing, tampered, expired and wrong-audience tokens", async () => {
  await expect(verifier.authenticate(undefined)).rejects.toThrow(
    "UNAUTHORIZED",
  );
  await expect(
    verifier.authenticate("Bearer " + (await token("other"))),
  ).rejects.toThrow("UNAUTHORIZED");
  const signed = await token();
  await expect(
    verifier.authenticate("Bearer " + signed.slice(0, -8) + "invalidx"),
  ).rejects.toThrow("UNAUTHORIZED");
  const expired = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer("https://identity.example/realm")
    .setAudience("wagering")
    .setSubject("a")
    .setExpirationTime(1)
    .sign(pair.privateKey);
  await expect(verifier.authenticate("Bearer " + expired)).rejects.toThrow(
    "UNAUTHORIZED",
  );
});
test("an unknown signing key remains an authentication failure", async () => {
  const unknown = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "unknown" })
    .setIssuer("https://identity.example/realm")
    .setAudience("wagering")
    .setSubject("client-a")
    .setIssuedAt()
    .setExpirationTime("1m")
    .sign(pair.privateKey);
  await expect(verifier.authenticate("Bearer " + unknown)).rejects.toThrow(
    "UNAUTHORIZED",
  );
});
for (const response of [
  () => new Response("unavailable", { status: 503 }),
  () => new Response("invalid json"),
  () => Response.json({ keys: "invalid" }),
])
  test("JWKS infrastructure errors return service unavailable", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: response,
    });
    const remote = new IdentityProvider({
      authMode: "oidc",
      issuer: "https://identity.example/realm",
      audience: "wagering",
      jwksUrl: server.url.href,
    });
    try {
      await expect(
        remote.authenticate("Bearer " + (await token())),
      ).rejects.toThrow("IDENTITY_UNAVAILABLE");
    } finally {
      server.stop(true);
    }
  });
test("unreachable JWKS returns service unavailable", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const url = server.url.href;
  server.stop(true);
  const remote = new IdentityProvider({
    authMode: "oidc",
    issuer: "https://identity.example/realm",
    audience: "wagering",
    jwksUrl: url,
  });
  await expect(
    remote.authenticate("Bearer " + (await token())),
  ).rejects.toThrow("IDENTITY_UNAVAILABLE");
});
