# Production Operations & Security Baseline — ParikshaHub

## 1. Secret Management & Encryption

- Local development uses `.env` (gitignored); `.env.example` contains placeholders only.
- Production deploys should inject `JWT_PRIVATE_KEY_PEM`, `JWT_PUBLIC_KEY_PEM`, DB/Redis/RMQ/MinIO credentials, and per-vendor HMAC webhook secrets via external secret mounts (Docker Secrets / KMS / Vault). These external vaults are not provisioned inside this local repository.
- `ENABLE_DEV_AUTH=true`, `CLOCK_MODE=fixed`, wildcard `CORS_ORIGIN`, plaintext non-localhost `JWKS_URL`, and default `dev_*_change_me` secrets (even when omitted and defaulted by Zod) are programmatically blocked at startup whenever `NODE_ENV=production`.
- Passwords use `scrypt` with constant-time verification (`timingSafeEqual`), QR tokens use HMAC-SHA256 signatures, and object storage assets live in MinIO (note: MinIO server-side encryption/SSE and scoped IAM bucket policies are **not** yet configured in local `docker-compose.yml`).

## 2. RBAC, Candidate Isolation & Audit Logs

- 8 RBAC roles enforced via `RS256` JWT claims (`requireRoles`).
- Candidate data isolation enforced via `requireCandidateIsolation` (`CANDIDATE` actors cannot access another `candidateId`).
- `audit_logs` tables across all 8 schemas are enforced append-only via PostgreSQL triggers (`prevent_audit_mutation`).

## 3. Backup, Restore & Disaster Recovery

- **Target only, not verified:** Tier 1 (`payment`, `examination`, `scoring`, `result` DBs + MinIO OMR scans) aims for `RPO <= 1 min` (WAL/PITR) and `RTO <= 15 min`.
- This repository does not provision WAL archiving, object-store replication, automated restore drills, or evidence that these targets are met. Do not use these values as an operational commitment until they are deployed and measured.
- Tier 2 (`Redis`) is intended as an ephemeral cache. Rebuild behavior must be validated per key family before treating all Redis state as disposable.

## 4. Monitoring & Resource Limits

- Structured JSON logs via `pino` with redacted auth fields and `correlationId`/`traceId` mixins.
- Prometheus (`http://localhost:9090`) scrapes `/metrics` from all 6 services (`4000-4005`) and all 4 workers (`4201-4204`) with SLO alert rules in `infrastructure/prometheus/alerts.yml`; Grafana (`http://localhost:3001`) auto-provisions the `ParikshaHub — System & Worker Overview` dashboard.
- `docker-compose.yml` binds all local infra ports to `127.0.0.1` and enforces explicit CPU/memory limits; `docker-compose.full.yml` provides the containerized multi-service override.
- Manual backup/restore helper scripts live at `scripts/backup-postgres.ps1` and `scripts/restore-postgres.ps1`.

## 5. Database Roles and Migrations

- Runtime `svc_*` roles are intended for DML only. Schema changes use `pariksha_migrator` through `DATABASE_URL_MIGRATION`.
- For an existing database initialized before this split, run `infrastructure/postgres/harden-runtime-roles.sql` as the database administrator, then deploy migrations using the migration URL. Review role changes against the target database before applying them.
