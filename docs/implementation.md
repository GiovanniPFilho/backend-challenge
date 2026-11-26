# Implementation ledger

Authority: original README sections 1–14 and approved chat plan including security.
Branch: feat/distributed-wagering. Preserve original challenge text.
Tasks: domain; schema; financial case; HTTP/security; workers; Compose/identity; tests; docs/review.
Ruling: requested clean checkout, feature branch instead of another directory.
Ruling: MikroORM transactional EntityManager and per-wallet row locks.
Ruling: PostgreSQL financial deduplication; Redis admission control only.
Ruling: OIDC default; explicit local-only demo mode.
Environment: Docker denied by OS account and sudo requires password. Native PostgreSQL available.
Progress: implementation and final review fixes complete; verification details in docs/verification.md.

Implementation evidence: Bun strict compilation passed. 28 unit + 39 integration tests passed with
real isolated PostgreSQL/Redis/MiniStack, including real crash recovery and restricted app-role privileges.
Ruling: Split wallet operations from wager processing to keep modules focused without generic repositories.
Ruling: Fix cursor bigint bounds before SQL and freeze transaction/event snapshots; regression tests passed.
Ruling: Preserve original README challenge text and prepend local quickstart; details in docs/USAGE.md.
Docker Compose configuration passes; container startup remains unverified because the Docker socket is unavailable.
Native Keycloak 26.8.2 realm import and real token-based HTTP/SQS demonstrations passed.
Final independent review: completed; report captured in /tmp/backend-challenge-final-review.md during this session.
Ruling: wait for all outbox/consumer batch members to settle before propagating an error. Both lifetime
regressions failed before the fix and pass now; bounded shutdown retains the documented grace deadline.
Ruling: check reference availability before deadline rejection. A reference visible at retry is accepted
even after the deadline; only unresolved references expire. The late-arrival consequence is explicit in ARCHITECTURE.md.
Ruling: classify key-fetch failures at the resolver boundary as 503. Unknown signing keys, invalid signatures,
claims and roles remain authentication failures. Malformed/HTTP/unreachable key endpoints have regressions.
Ruling: retain README's per-type reversal uniqueness (REFUND and ROLLBACK are distinct), and explicitly avoid
claiming strict cross-publisher notification order. These require a changed product contract to strengthen.
Ruling: the demo retries 429 once according to Retry-After and fails on unsuccessful replay/reconciliation.
No second review loop or unrelated refactor was added after the independent review.

Documentation update: move the byte-for-byte original challenge to docs/CHALLENGE.md and make README.md
a concise Portuguese guide to architecture, Compose, demonstrations, tests and lifecycle commands.
This supersedes the earlier decision to keep the challenge as a README suffix.
