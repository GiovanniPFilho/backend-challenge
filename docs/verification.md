# Verification evidence

Date: 2026-11-26. Branch: feat/distributed-wagering.

Executed in this session:
- Bun 1.4.5; TypeScript strict check: exit 0.
- Unit suite: 28 passed, zero failed.
- Integration suite: 39 passed, zero failed, against real temporary PostgreSQL, Redis 8.0.5 and MiniStack 1.5.38.
- Integration covered three processes, 50 concurrent duplicate operations, contending bets, independent wallets,
  real SQS inbox/redelivery/DLQ, bounded infrastructure retries, concurrent outbox publishers,
  process termination after SQL commit and after SQS publication, SIGTERM, reference expiry/restarts,
  original replay balances, ledger constraints, outbox-induced rollback and reversible migrations.
- Security tests covered signed/tampered/expired/wrong-audience JWTs, resource isolation, spoofed player/wallet,
  SQL-looking identifiers, unknown fields, body limit, shared quotas and restricted PostgreSQL role.
- Final review regressions reproduced the old failures before fixes: early batch completion after a member
  rejects, expiry rejection despite an available reference, and JWKS outages reported as invalid credentials.
  Both worker batch lifetimes, resolved references after expiry, and HTTP/malformed/unreachable JWKS are covered.
- Keycloak 26.8.2 was started from its official distribution with temporary Java 21. The supplied realm
  imported successfully. Real client-credentials tokens authenticated an HTTP BET with replay and consistent
  reconciliation (100.00 to 75.00 BRL), and an SQS WIN with HTTP replay and consistent reconciliation.
  The demo also exercised 429/Retry-After with a successful bounded retry; response bodies are consumed
  before waiting so their request timeout does not expire during the rate-limit delay.
- Formatting check: passed. Docker Compose configuration: parsed successfully.
- Original challenge content is preserved byte-for-byte in docs/CHALLENGE.md; README.md is the concise operational guide. No tests are inside src/.

Environment limitation: Docker socket permission denied at OS level; sudo needs interactive authentication.
The complete container build/start has not been executed here.
Native services, the real Keycloak import and local JWKS tests are not represented as a verified Docker deployment.
Full test output for the session is in /tmp/backend-challenge-full-tests.log (temporary, not committed).
No production system, cloud account or shared repository was changed; no push or merge was performed.
