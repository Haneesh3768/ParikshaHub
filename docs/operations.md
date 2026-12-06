# Operations notes

## Local run

Start every container, migration, simulator, and worker from the repository root:

    docker compose up --build -d

Check the APIs and supporting services:

    docker compose ps
    docker compose logs -f examination-api scan-validation-worker admit-card-worker-1 admit-card-worker-2

Run type checks and tests with `pnpm check`, `pnpm --filter @parikshahub/candidate-api test`, and `pnpm --filter @parikshahub/examination-api test`. Run seeded scenarios from the README. Keep local data with `docker compose down`; remove the volumes only with `docker compose down -v`.

## Services and scaling

- Candidate API: port 3001; owns the candidate/payment database and signed gateway callbacks.
- Examination API: port 3002; owns its database and allocation, admit-card, scan, and scoring routes.
- Local React/Vite demo UI: `http://localhost:5173/`; it provides candidate, board-admin, operations, and department demo accounts. Its Vite server issues signed HttpOnly sessions and checks role access before proxying API requests. Compose binds API and infrastructure ports to host loopback; the UI is the only externally reachable port by default.
- Integration API: port 3003; hosts the signed gateway simulator.
- Candidate PostgreSQL: host port 5433. Examination PostgreSQL: host port 5434.
- RabbitMQ management: port 15672. Redis: 6379. SeaweedFS S3: 8333.
- Admit-card workers: two Compose services. To add copies of the fast worker service: `docker compose up --scale admit-card-worker-2=3 -d`.
- Scan-validation workers: `docker compose up --scale scan-validation-worker=3 -d`.

The admit-card worker 1 service has a deliberate 12-second processing delay so the kill/restart scenario has a reliable interruption window. Worker 2 has no injected delay. Remove the delay configuration for performance measurements.

## Recovery behavior

- Payment callbacks are signed and idempotent. The candidate outbox is retried if RabbitMQ is unavailable. Reconciliation checks are recorded in the same database transaction as callback processing.
- Allocation runs are built from a normalized snapshot and serialized by a PostgreSQL advisory lock. A repeated input hash reuses its completed run.
- Admit-card job claims are leases. If a worker stops mid-job, another worker can reclaim after the 30-second lease expires. S3 keys and database uniqueness constraints prevent duplicate active cards for the same job.
- Scan chunk records and outbox events commit together after the S3 object write. The scan-validation consumer ACKs only after the object exists and its event ID is recorded. Invalid events land in a durable dead-letter queue; manual DLQ replay tooling is not implemented.
- A corrupt image creates a durable operator alert with the quarantine transaction. Review decisions are append-only and idempotent; acknowledging a rescan request leaves the original batch quarantined. Use a new scan batch for replacement images. The reviewer ID is currently caller-supplied and unauthenticated.
- Database containers and S3 files use named volumes. Backups, restore drills, retention, and encryption-at-rest are not configured in this local prototype.

## Capacity and failure limits

The assessment describes 2,000,000 result lookups in an hour (about 556 lookups/second on average) and 900,000 notifications in 30 minutes (500 sends/second). The prototype builds a PostgreSQL result read model and verifies 80 result rows while scoring workers are stopped; its notification runner verifies 240 recipients and the shared 100-SMS/s cap. A bounded local result-read smoke run completed 5,000 requests at concurrency 100 with zero failures, 876 requests/second, and 175 ms p95 latency against 80 seeded candidates. This is one local container and does not establish the assessment's sustained 2-million/hour target, larger-data behavior, or multi-instance capacity. The stated SMS vendor can send at most 180,000 messages in 30 minutes, so it cannot meet the 900,000 target by itself. A production test must measure database contention, read-model lookup latency, notification queue age, RabbitMQ queue depth, object-store throughput, worker retry rates, and API latency at representative data volumes.

No provider/region or deployment shape has been chosen, so a monthly cloud cost is not estimated here. A quote needs the target region, database sizing/HA, retained image/PDF volume, egress, and notification-vendor pricing.

## Security and alerts still required

Demo login is not production identity management: accounts are shared, synthetic candidate and department records are not scoped to an owner, and operational actions are intended for assessment data. Before any public hosting, replace all demo passwords and the signing secret, terminate traffic with TLS, enable secure cookies, and expose only the UI proxy. Before real candidate use, add individual accounts, candidate/department record ownership, PII access auditing, backups, and retention policies. Alert on outbox age, queue depth/DLQ growth, expired/retried admit-card jobs, scan quarantine count, database health, and object-store errors.
