# Security model

## Boundaries and identities

OIDC is enabled by default. RS256 signatures, issuer, audience, expiry and subject are checked against a configured JWKS endpoint. The caller cannot choose a key URL or verification algorithm. Demo mode is explicit and rejected in production mode. No password/user table is implemented.

Missing or invalid credentials and unknown signing keys return 401. Failure to fetch or parse the configured identity key set returns 503, preserving the distinction between invalid credentials and unavailable infrastructure. Unverified claims never grant access when identity infrastructure fails.

Roles are provider and operator. Provider identity and allowed player IDs originate in verified identity claims, never HTTP bodies. Provider transaction reads are scoped by provider and player in SQL. Wallet reads and locks are scoped by permitted players. A command's player must also match its wallet. Resource authorization occurs before replay returns a stored balance. Unauthorized resources return 404; administrative roles are required for opening funded wallets, reconciliation and metrics. Two providers can legitimately share access to the same player's wallet while retaining separate transaction identities. The fixture realm demonstrates service accounts, not a customer registration/login product.

Queue senders are an internal trusted channel per challenge scope. Their messages still undergo the exact domain contract validations and player/wallet/reference consistency checks. Production deployments must give producers send-only permissions and consumers receive/delete/change-visibility permissions on specific queues. The emulator is not an internet-facing authenticated AWS service.

## Distributed request admission

All instances share Redis counters. A single atomic script checks/increments the time windows, using Redis time and expiring keys. Rotation between client credentials does not reset provider quotas. Actor identity and policy form keys; arbitrary transaction IDs cannot create quota exemptions. Redis is NOT used for financial idempotency.

Initial, unbenchmarked limits:
- Transactions: 100/second and 3000/minute per authenticated provider.
- Queries: 300/minute per authenticated subject.
- Wallet creation: 10/minute per authorized subject.
- Reconciliation: 10/minute per operator and 1/minute per wallet.
- Coarse pre-authentication barrier: 1000/second and 10000/minute per direct peer IP.

IP is only a coarse safety barrier: identities have independent quotas even behind a shared address. This app does not trust X-Forwarded-For; do not expose it behind a proxy without explicitly designing trusted proxy ranges and testing real-client attribution. Redis capacity exhaustion or loss refuses financial admission with 503; Redis reconnects automatically. Quota exhaustion is 429 with Retry-After. Probes remain public and liveness remains independent of Redis; dependency readiness is cached for one second. Replays still count as requests. Fifty concurrent duplicate financial requests remain below the default admission quota and have a separate database concurrency test.

Limits are local evaluation defaults, not a capacity promise or proof of DDoS resistance. Fixed windows allow boundary bursts. A token bucket or gateway protection is a valid later alternative after measurement. No distributed Redis high availability is configured. SQS admission is bounded by batch size, connection pools, attempts and visibility; accepted messages are not discarded because of an HTTP quota.

## Injection and validation

All dynamic SQL values are parameters. Dynamic SQL fragments used for internal predicates are application-owned constants; HTTP fields never become table/column names. JSON input is capped at 16 KiB, unknown fields are rejected, identifiers have length/control-character limits, UUIDs are validated, money has exact scale/range checks, and ledger pages are limited to 100 records. SQL-looking strings are data, not blacklisted words. No eval, shell interpolation or caller-chosen remote URL is used to process business messages.

There is no LLM/AI integration in this challenge. Prompt-like input remains inert data. No claim is made that keyword filtering prevents prompt injection. If AI is introduced, external messages/logs/documents must be treated as untrusted data; model output must be validated; tools require explicit authorization outside the model; a model must not execute arbitrary SQL or financial writes. Add direct/indirect injection tests before enabling that feature.

No browser origins are enabled by default. CORS is not authorization. Bearer tokens are explicitly sent in Authorization and cookies are not used; a future cookie-based browser integration needs CSRF controls. Outside localhost evaluation, terminate TLS with a configured trusted ingress and use TLS for external dependencies.

## Persistence and operation

Application and migration database credentials are separate. The app cannot create/drop schema or update/delete ledger. Ledger triggers also reject update/delete/truncate for table owners. Deferred checks reject balance changes without a corresponding immutable ledger. PostgreSQL constraints enforce uniqueness and non-negativity. Versioning prevents silent state changes and terminal transactions cannot be rewritten.

Containers run the application without root, with a read-only filesystem, temporary writable cache, dropped capabilities and no-new-privileges. PostgreSQL and Redis have no published host ports. Published app/Keycloak/emulator ports bind to loopback. Keycloak uses start-dev and all Compose/realm credentials are public LOCAL FIXTURES: replace credentials, issuer/realm, TLS and persistence topology before any deployment beyond local evaluation. Do not reuse the supplied realm outside this challenge.

Logs contain operation identifiers and outcomes, not credentials, SQL errors, financial request bodies or player identifiers. Metrics use bounded status/component labels. Errors are generic and correlation IDs connect responses to diagnostics. The lock and SQL statement timeouts bound database waits; socket/header/body limits constrain HTTP resource use. Versioned dependencies are locked in bun.lock and container version tags are explicit.

## Security verification

bun run test:security requires the same real PostgreSQL and Redis as integration tests. It checks verified/tampered/expired/wrong-audience tokens, cross-provider/player access, spoofed wallet IDs, administrative fields, SQL-looking data, oversized JSON, shared quotas across three limiter instances and Redis loss. Financial tests additionally prove immutable history, balance constraints and atomic rollback on outbox failure. This is automated regression coverage, not an independent penetration-test certificate.
