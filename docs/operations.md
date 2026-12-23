# Production Operations & Security Baseline — ParikshaHub

## 1. Secret Management & Encryption

- Local development uses `.env` (gitignored); `.env.example` contains placeholders only.
- Production deploys inject `JWT_PRIVATE_KEY_PEM`, `JWT_PUBLIC_KEY_PEM`, DB/Redis/RMQ/MinIO credentials, and per-vendor HMAC webhook secrets via external secret mounts (Docker Secrets / KMS / Vault).
- `ENABLE_DEV_AUTH=true` is programmatically blocked at startup whenever `NODE_ENV=production`.
- Passwords use `scrypt` with constant-time verification (`timingSafeEqual`), QR tokens use HMAC-SHA256 signatures, and object storage assets use MinIO SSE + short-lived presigned URLs.

## 2. RBAC, Candidate Isolation & Audit Logs

- 8 RBAC roles enforced via `RS256` JWT claims (`requireRoles`).
- Candidate data isolation enforced via `requireCandidateIsolation` (`CANDIDATE` actors cannot access another `candidateId`).
- `audit_logs` tables across all 8 schemas are enforced append-only via PostgreSQL triggers (`prevent_audit_mutation`).

## 3. Backup, Restore & Disaster Recovery

- Tier 1 (`payment`, `examination`, `scoring`, `result` DBs + MinIO OMR scans): `RPO <= 1 min` (WAL/PITR), `RTO <= 15 min`.
- Tier 2 (`Redis`): Ephemeral cache; safely rebuildable from PostgreSQL on restart.

## 4. Monitoring & Resource Limits

- Structured JSON logs via `pino` with redacted auth fields and `correlationId`/`traceId` mixins.
- Prometheus (`http://localhost:9090`) scrapes `/metrics` from `api-gateway`; Grafana (`http://localhost:3001`) auto-provisions the `ParikshaHub — Gateway & System Overview` dashboard.
- `docker-compose.yml` enforces explicit CPU/memory limits on all containers.
