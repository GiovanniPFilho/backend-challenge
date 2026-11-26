# Backend challenge

Read README.md, docs/CHALLENGE.md (original requirements), ARCHITECTURE.md and docs/SECURITY.md.

- Bun 1.x only as runtime/package manager/test runner; TypeScript strict; NestJS; MikroORM 6.6; PostgreSQL.
- Domain files never import NestJS/ORM. Money uses decimal strings and Decimal, never number.
- Tests belong in tests/, never src/. Unit: bun test tests/unit. Check: bun run check.
- Full container suite: docker compose --profile test run --rm tests.
- Database integration tests require TEST_DATABASE_URL pointing at a disposable database ending in _test.
- Redis and SQS integration tests require real services; no fallback mock backend.
- Financial admission/deduplication belongs to PostgreSQL; Redis is only rate limiting.
- One wallet row lock per financial operation. No global financial lock. Migrations use a separate schema lock.
- Wallet, transaction, ledger, inbox and outbox are committed atomically. Never publish while SQL is open.
- Ledger is append-only in both application and schema. Terminal transaction states cannot change.
- Queries bind values; dynamic SQL fragments must be application-owned constants.
- Authentication defaults to external OIDC. Demo mode is explicit and forbidden with NODE_ENV=production.
- Resource authorization uses verified identities, including provider and player grants. Never trust body roles.
- Public local-only credentials in docker/ are fixtures, not production credentials.
- Do not log tokens, player IDs, complete request bodies, SQL errors or financial payloads.
- Do not run down migrations against retained financial data. Do not publish or push changes automatically.
