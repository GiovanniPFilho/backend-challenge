// Public credentials for the loopback-only demonstration. Never use this realm in production.
const player = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1";
function claim(name: string, value: string, jsonType = "String"): object {
  return {
    name,
    protocol: "openid-connect",
    protocolMapper: "oidc-hardcoded-claim-mapper",
    config: {
      "claim.name": name,
      "claim.value": value,
      "jsonType.label": jsonType,
      "access.token.claim": "true",
      "id.token.claim": "false",
    },
  };
}
const clients = ["operator", "provider-a", "provider-b"].map((client) => ({
  clientId: client,
  enabled: true,
  publicClient: false,
  secret: "local-" + client + "-secret",
  serviceAccountsEnabled: true,
  standardFlowEnabled: false,
  directAccessGrantsEnabled: false,
  protocol: "openid-connect",
  protocolMappers: [
    {
      name: "api-audience",
      protocol: "openid-connect",
      protocolMapper: "oidc-audience-mapper",
      config: {
        "included.custom.audience": "wagering",
        "access.token.claim": "true",
        "id.token.claim": "false",
      },
    },
    claim(
      "realm_access.roles",
      JSON.stringify([client === "operator" ? "operator" : "provider"]),
      "JSON",
    ),
    ...(client === "operator"
      ? []
      : [
          claim("provider_id", client),
          claim("player_ids", JSON.stringify([player]), "JSON"),
        ]),
  ],
}));
await Bun.write(
  new URL("../docker/wagering-realm.json", import.meta.url),
  JSON.stringify(
    {
      realm: "wagering",
      enabled: true,
      sslRequired: "none",
      accessTokenLifespan: 300,
      roles: { realm: [{ name: "operator" }, { name: "provider" }] },
      clients,
    },
    null,
    2,
  ) + "\n",
);
