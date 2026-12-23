# Foundation & Security — Operations Guide

Welcome to your **Phase 1 Handover Guide**. This document explains everything built in Phase 1, how each piece works internally, how to test every invariant manually yourself, and how to defend these engineering choices in technical interviews.

---

## 1. Exact Change Manifest (What Was Built)

### Root & Infrastructure

- [package.json](file:///d:/Projects/Pariksha-Hub/package.json), [pnpm-workspace.yaml](file:///d:/Projects/Pariksha-Hub/pnpm-workspace.yaml), [tsconfig.base.json](file:///d:/Projects/Pariksha-Hub/tsconfig.base.json), [eslint.config.mjs](file:///d:/Projects/Pariksha-Hub/eslint.config.mjs), [.prettierrc](file:///d:/Projects/Pariksha-Hub/.prettierrc), [.prettierignore](file:///d:/Projects/Pariksha-Hub/.prettierignore), [vitest.config.ts](file:///d:/Projects/Pariksha-Hub/vitest.config.ts), [.env.example](file:///d:/Projects/Pariksha-Hub/.env.example)
- [docker-compose.yml](file:///d:/Projects/Pariksha-Hub/docker-compose.yml) — Postgres 16 (host port `5433` -> container `5432` to avoid local `5432` conflicts), Redis 7, RabbitMQ 3.13 Management, MinIO + bucket initializer (`cgr.dev/chainguard/minio:latest`), Prometheus v3.2, Grafana 11.5
- [init-schemas.sql](file:///d:/Projects/Pariksha-Hub/infrastructure/postgres/init-schemas.sql) — creates 8 isolated schemas (`application`, `payment`, `examination`, `admit_card`, `scanning`, `scoring`, `result`, `notification`) + 8 least-privilege `svc_*` roles + `svc_health`
- [prometheus.yml](file:///d:/Projects/Pariksha-Hub/infrastructure/prometheus/prometheus.yml) and Grafana provisioning under `infrastructure/grafana/provisioning/`

### Shared Workspace Packages (`backend/packages/`)

- `@pariksha/shared-config` (`backend/packages/shared-config/src/`): `Clock` (`SystemClock` / `InjectableClock`), `SCALE_PROFILES` (`SMOKE`/`MEDIUM`/`FULL`), `loadGatewayEnv` (Zod validation + prod safety checks)
- `@pariksha/contracts` (`backend/packages/contracts/src/`): 8 RBAC `ROLES`, `AuthClaimsSchema`, `DEFAULT_SCORING_RULE` & `calculateRawScore` (`+1 / -0.25 / 0 / +1 dropped`), `NOTIFICATION_DELIVERY_STATES`, `ATTENDANCE_RECONCILIATION_STATES`, `EventEnvelopeSchema`
- `@pariksha/observability` (`backend/packages/observability/src/`): `AsyncLocalStorage` trace context, Pino logger with field redaction & automatic `correlationId`/`traceId`/`actorId` mixin, Express tracing middleware, Prometheus metrics registry
- `@pariksha/database` (`backend/packages/database/src/`): `createPgPool`, `withTransaction`, `buildReliabilityTablesSql` (`outbox_events`, `processed_events`, append-only `audit_logs` + DB mutation trigger), `enqueueOutboxEvent`, `claimPendingOutboxEvents` (`FOR UPDATE SKIP LOCKED`), `tryRecordProcessedEvent`, `writeAuditLog`
- `@pariksha/event-utils` (`backend/packages/event-utils/src/`): `RabbitMqClient` (topic + DLX + TTL retry queues + priority queues + publisher confirms), `OutboxRelay`, `IdempotentConsumer`, `EventUpcasterRegistry`

### Applications & Tests

- `@pariksha/api-gateway` (`backend/services/api-gateway/src/`, port `4000`): RS256 `JwtService` + JWKS (`/.well-known/jwks.json`), `createRequireAuth`, `requireRoles`, `requireCandidateIsolation`, Redis/fallback rate limiter, dependency readiness probes (`/readyz`), `/healthz`, `/metrics`, `/api/v1/system/health`, `/api/v1/auth/dev-token`, `/api/v1/auth/me`, `/api/v1/candidates/:candidateId/isolation-probe`, `/api/v1/admin/system-status`
- `@pariksha/web` (`frontend/src/`, port `5173`): React + Vite + Ant Design shell with live dependency probes, 8-role dev switcher, and interactive RBAC/BOLA test workbench
- Tests: `tests/unit/phase-1/*.test.ts` (4 files, 12 tests) and `tests/integration/infrastructure/infra-isolation.integration.test.ts`

---

## 2. How Phase 1 Works Internally

1. **Request Tracing & Security Chain (`backend/services/api-gateway/src/app.ts`):**
   - Every HTTP request enters `createTracingMiddleware`, which reads or creates `x-correlation-id` and `x-trace-id`, binds an `AsyncLocalStorage` context, echoes headers back in the response, and records Prometheus duration histograms + Pino structured JSON logs on completion.
   - `createRateLimiter` increments a time-bucket key in Redis (`INCR` + `PEXPIRE`) and falls back gracefully to in-memory tracking if Redis isn't ready, returning `429 RATE_LIMIT_EXCEEDED` once exhausted.
   - `createRequireAuth` verifies the `RS256` JWT signature, sets `req.auth`, and updates the trace store (`setTraceActor`) so subsequent logs capture `actorId` and `actorRole`.
   - `requireCandidateIsolation` prevents **BOLA/IDOR** attacks: if `req.auth.role === 'CANDIDATE'`, `req.auth.candidateId` must strictly match `:candidateId`, returning `403 CANDIDATE_ISOLATION_VIOLATION` otherwise.

2. **Database Isolation & Transactional Reliability (`infrastructure/postgres/init-schemas.sql` + `@pariksha/database`):**
   - Rather than one shared schema, `init-schemas.sql` creates 8 isolated schemas and gives each `svc_<domain>` role permissions **only** on its own schema (`REVOKE ALL` on `public`, `search_path` pinned). Even if a bug occurs in Application code, it physically cannot query Payment or Scoring tables at the Postgres level.
   - Inside each schema, `outbox_events` and `processed_events` share the exact ACID transaction with domain writes, while `audit_logs` has a `BEFORE UPDATE OR DELETE` PostgreSQL trigger preventing history tampering.

3. **At-Least-Once Delivery, Deduplication & Upcasting (`@pariksha/event-utils`):**
   - `OutboxRelay` claims `PENDING` outbox rows using `SELECT ... FOR UPDATE SKIP LOCKED` (so multiple relay instances never publish the same row simultaneously) and waits for RabbitMQ publisher confirms before marking `PUBLISHED`.
   - `IdempotentConsumer` inserts `(eventId, consumerGroup)` into `processed_events` (`ON CONFLICT DO NOTHING`) inside the same transaction as the handler; duplicate deliveries short-circuit cleanly with `ACK`, while transient handler errors move messages through TTL retry queues (`10s -> 60s -> 5m`) before reaching `.dlq`.

---

## 3. Hands-On Manual Testing Playbook

> **Step 0 Note:** Docker Desktop must be running on Windows. ParikshaHub's PostgreSQL container maps host port `5433` (`localhost:5433`) to container `5432` so it never conflicts with a local PostgreSQL installation on port `5432`.

### Step 1: Start Infrastructure & Run Live Integration Tests

```powershell
cd d:\Projects\Pariksha-Hub
docker compose up -d
docker compose ps
pnpm test:integration
```

**Expected Output:**

- All containers (`postgres`, `redis`, `rabbitmq`, `minio`, `prometheus`, `grafana`) show `Up (healthy)` (and `minio-init` exited `0`).
- `pnpm test:integration` passes all 3 live integration suites (cross-schema denial + audit trigger, Outbox -> RabbitMQ -> duplicate event deduplication, MinIO + live Gateway `/readyz`).

### Step 2: Start API Gateway & React Web Console

```powershell
pnpm dev
```

Open **http://localhost:5173** in your browser:

1. Check **Infrastructure Readiness**: PostgreSQL, Redis, RabbitMQ, and MinIO should all show green `HEALTHY` with sub-10ms latencies and `ALL SYSTEMS READY`.
2. Keep **Dev Role** on `CANDIDATE` (bound to Candidate A `11111111-...`):
   - Click **Access Candidate A** -> Expect **HTTP 200** (`allowed: true`).
   - Click **Access Candidate B (Isolation Test)** -> Expect **HTTP 403** (`CANDIDATE_ISOLATION_VIOLATION`).
   - Click **Call Admin Endpoint** -> Expect **HTTP 403** (`FORBIDDEN_ROLE`).
   - Click **Test Unauthenticated (401)** -> Expect **HTTP 401** (`UNAUTHORIZED`).
3. Switch **Dev Role** in top-right dropdown to `SUPER_ADMIN`:
   - Click **Call Admin Endpoint** -> Expect **HTTP 200** (`authorizedAs: "SUPER_ADMIN"`).

### Step 3: Manual API & Header Verification (PowerShell)

```powershell
# 1. Check readiness and correlation ID echo
Invoke-WebRequest http://localhost:4000/readyz -Headers @{"x-correlation-id"="manual-check-1"} | Select-Object StatusCode, Headers, Content

# 2. Fetch RS256 JWKS public key
Invoke-RestMethod http://localhost:4000/.well-known/jwks.json | ConvertTo-Json -Depth 5

# 3. Inspect Prometheus metrics
(Invoke-WebRequest http://localhost:4000/metrics).Content | Select-String "pariksha_http_requests_total"
```

### Step 4: Direct Infrastructure Inspection (Proving Real State)

1. **PostgreSQL Isolation & Outbox Proof:**
   ```powershell
   # Connect as svc_application and prove cross-schema read fails:
   docker exec -it pariksha-postgres psql -U svc_application -d pariksha_hub -c "\dt"
   docker exec -it pariksha-postgres psql -U svc_application -d pariksha_hub -c "SELECT * FROM examination.processed_events;"
   ```
   Expected: First command shows `application` tables; second fails with `ERROR: permission denied for schema examination`.
2. **RabbitMQ Management UI:** Open **http://localhost:15672** (login `pariksha` / `dev_rmq_change_me`) -> check Exchanges (`pariksha.events`, `pariksha.dlx`) under vhost `/pariksha`.
3. **MinIO Console:** Open **http://localhost:9001** (login `pariksha_minio` / `dev_minio_change_me`) -> verify `pariksha-docs`, `pariksha-cards`, and `pariksha-sheets` exist with Versioning enabled.
4. **Prometheus & Grafana:** Open **http://localhost:9090/targets** (check `pariksha-api-gateway` target) and **http://localhost:3001** (`admin` / `dev_grafana_change_me`) -> browse `ParikshaHub — Gateway & System Overview`.

---

## 4. Interview Defense Brief (Phase 1 Mastery)

1. **Q: Why use 8 isolated PostgreSQL schemas with separate roles instead of 8 Docker Postgres containers or 1 shared schema?**  
   _Answer:_ Running 8 separate Postgres instances locally bloats RAM without adding architectural value, whereas 1 shared schema creates accidental cross-service joins and tight coupling. Least-privilege Postgres roles (`svc_application` cannot even `SELECT` from `examination` or `payment`) enforce strict service boundaries at the DB permission layer while keeping local setup one container, and extracting a schema to its own physical RDS/Postgres instance later requires only changing a connection string.
2. **Q: Why implement `InjectableClock` and quarter-point integer scoring right in Phase 1?**  
   _Answer:_ Exam cutoffs, DLR timeouts, and exact-minute result publication cannot be tested reliably with `Date.now()` and `sleep()`. Injecting `Clock` makes time deterministic. Similarly, scoring `-0.25` in binary IEEE-754 floating point accumulates drift across 150 questions; computing in integer quarter-points (`+4 / -1 / 0 / +4 dropped`) guarantees exact decimal arithmetic (`-37.50`).
3. **Q: How do you prevent double-processing when RabbitMQ redelivers a message, or multiple workers poll the outbox?**  
   _Answer:_ Outbox polling uses `SELECT ... FOR UPDATE SKIP LOCKED` so concurrent relays claim disjoint rows. Consumers insert `(eventId, consumerGroup)` into `processed_events` with `ON CONFLICT DO NOTHING` inside the _same_ local database transaction as the domain mutation, ensuring crash or redelivery never duplicates side effects.
