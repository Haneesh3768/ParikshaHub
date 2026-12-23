# Application & Payment — Operations Guide

Welcome to your **Phase 2 Handover Guide** covering Candidate Registration/Authentication, Profile & MinIO Photo/Document Management, Application Submission & Server-Side Fee Calculation, Payment Processing, the Payment Gateway Simulator, and **Scenario 1**.

---

## 1. Exact Change Manifest (What Was Built)

### Prisma Schemas & Migrations

- [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/prisma/application/schema.prisma) + [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/prisma/application/migrations/202612220001_init_application/migration.sql) (`application` schema: `candidates`, `candidate_profiles`, `candidate_documents`, `applications`, `application_number_seq`, `outbox_events`, `processed_events`, append-only `audit_logs`)
- [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/prisma/schema.prisma) + [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/prisma/migrations/202612220001_init_payment/migration.sql) (`payment` schema: `payment_intents` with `uq_active_payment_per_ref`, `payment_transactions` with `gateway_tx_id UNIQUE`, `refunds`, `outbox_events`, `processed_events`, append-only `audit_logs`)
- [run-prisma.mjs](file:///d:/Projects/Pariksha-Hub/scripts/run-prisma.mjs) — loads workspace `.env` cleanly across monorepo Prisma invocations

### Services, Simulators & Shared Packages

- `@pariksha/contracts` ([application-payment.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/application-payment.ts)): District/Department metadata, Zod enums, `calculateApplicationFee` (`GEN/OBC/EWS=₹500`, `SC/ST=₹250`, `PwD/Waiver=₹0`)
- `@pariksha/observability` ([auth-middleware.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/observability/src/auth-middleware.ts)): Shared JWKS/PEM RS256 verifier, RBAC, Candidate BOLA guard, and `requireInternalServiceSecret`
- `@pariksha/candidate-exam-service` (`port 4001`):
  - [password.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/application/password.ts) (`scrypt` + `timingSafeEqual`), [storage.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/application/storage.ts) (MinIO S3 + 120s presigned URLs), [router.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/application/router.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/index.ts) (`OutboxRelay` + `IdempotentConsumer` for `payment.succeeded`)
- `@pariksha/payment-service` (`port 4002`):
  - [payment-processor.ts](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/src/payment-processor.ts) (idempotent initiation, pessimistic `FOR UPDATE` webhook locking, monotonic state guard, active gateway reconciliation, exact-once `processRefundOnce`), [ports.ts](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/src/ports.ts), [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/src/app.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/src/index.ts)
- `@pariksha/simulators-payment-gateway` (`port 4101`, [app.ts](file:///d:/Projects/Pariksha-Hub/backend/simulators/payment-gateway/src/app.ts)) — configurable timeouts, outages, duplicate callbacks, delayed callbacks, late out-of-order failure callbacks, and HMAC-SHA256 signing
- `@pariksha/api-gateway` (`port 4000`, [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts), [proxy.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/proxy.ts)) — real `/auth/register` & `/auth/login`, JSON + raw `multipart/form-data` streaming proxy
- `@pariksha/web` (`port 5173`): [CandidatePortal.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/candidate/CandidatePortal.tsx), [AdminOperationsTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/operations/FinanceSimulatorPanel.tsx), [App.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/app/App.tsx)

### Tests

- Unit: [application-payment-rules.test.ts](file:///d:/Projects/Pariksha-Hub/tests/unit/application-payment/application-payment-rules.test.ts)
- Integration: [application-payment.integration.test.ts](file:///d:/Projects/Pariksha-Hub/tests/integration/application-payment/application-payment.integration.test.ts)
- Scenario 1 Runner: [scenario-01-payment-failures.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-01-payment-failures.test.ts)

---

## 2. How Phase 2 Works Internally

1. **Authentication & Strict Separation:** Candidate credentials live in `application.candidates` (`scrypt` salted hashes), never in Gateway. When registering or logging in, `api-gateway` delegates credential checks over an internal secret (`x-internal-service-secret`) and signs a short-lived `RS256` JWT. Downstream services verify the JWT cryptographically against Gateway's JWKS (`http://localhost:4000/.well-known/jwks.json`) and re-enforce Candidate BOLA isolation.
2. **Asset Security in MinIO:** Photos and documents upload straight to `pariksha-docs` via `multer` -> MinIO S3. Database rows store only `objectKey` and `sha256`. Reads issue short-lived `120s` presigned URLs only after ownership checks pass. Updating a photo increments `photoVersion` and inserts `candidate.photo.updated` into `application.outbox_events`.
3. **Server-Side Fee Calculation:** Clients never send a fee amount. `candidate-exam-service` computes `calculateApplicationFee` from verified `candidate_profiles`, and `payment-service` queries `/internal/applications/:id` directly before creating a `payment_intent`.
4. **Scenario 1 — Timeout, Duplicate & Delayed Callbacks:**
   - **Concurrent Double-Click Safety:** Partial unique index `uq_active_payment_per_ref` (`WHERE status IN ('INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED')`) rejects duplicate concurrent inserts at PostgreSQL level; `payment-service` catches `P2002` and cleanly returns the existing active intent.
   - **Gateway Timeout (`504`):** `payment-service` holds the intent in `PENDING_GATEWAY` (never losing it or allowing a second charge!).
   - **Duplicate / Delayed / Late-Fail Webhooks:** Every webhook verifies HMAC-SHA256 on raw request bytes (`x-gateway-signature`), locks the `payment_intents` row with `SELECT ... FOR UPDATE`, deduplicates `gateway_tx_id`, enforces a monotonic state guard (`SUCCEEDED` never regresses to `FAILED` and never emits a second `payment.succeeded` outbox row), and logs ignored callbacks in `payment_transactions`.
   - **Eventual Confirmation:** `OutboxRelay` flushes `payment.succeeded` to RabbitMQ -> `candidate-exam-service`'s `IdempotentConsumer` inserts into `application.processed_events` and marks `applications.status = 'PAYMENT_CONFIRMED'` in one atomic transaction.

---

## 3. Hands-On Manual Testing Playbook

### Step 1: Ensure Infra & Migrations Are Ready

```powershell
cd d:\Projects\Pariksha-Hub
docker compose up -d
pnpm db:generate
pnpm db:migrate
pnpm build
```

### Step 2: Run All Automated Tests (Unit + Integration + Scenario 1)

```powershell
pnpm test:unit
pnpm test:integration
pnpm test:scenarios
```

### Step 3: Start Everything & Test Manually in Browser

```powershell
pnpm dev
```

Open **http://localhost:5173**:

1. **Test Happy Path Candidate Flow (`Candidate Portal` tab):**
   - Register a new candidate (e.g., `aarav@test.in` / `9876543210` / `Password123!`).
   - Save profile (`GEN` category, uncheck `PwD`) -> note ₹500 fee applies.
   - Upload any `.png` / `.jpg` photo -> observe **Photo Version v1** and the live presigned image rendering from MinIO!
   - Upload any `.pdf` / `.png` under `ID_PROOF`.
   - Select 3 distinct districts + at least 1 department -> **Submit Application** -> observe `PH2026-000001`, `₹500.00`, `SUBMITTED_PAYMENT_PENDING`.
   - Click **Pay ₹500.00 Now**, then immediately click **Simulate Duplicate Pay Click** -> observe idempotent replay (`status: SUCCEEDED` once, zero double charges!), and click **Refresh Candidate State** -> application status transitions to **`PAYMENT_CONFIRMED`**.

2. **Test Scenario 1 Live via UI (`Finance & Simulator Ops` tab):**
   - Switch **Dev Role Switch** in header to `FINANCE_ADMIN` -> click **Finance & Simulator Ops** in sidebar.
   - Click **Load Scenario 1 Preset** (enables `504` timeout, `2` duplicate callbacks, `1200ms` delayed callback, and late reversed `FAILED` callback).
   - Switch back to **Candidate Portal**, register a _second_ candidate (`neha@test.in`), save profile + photo + submit application, and click **Pay ₹500.00 Now**.
   - Observe HTTP **`202 Accepted`** (`PENDING_GATEWAY`), then wait 2 seconds and refresh -> intent reaches **`SUCCEEDED`** (never regressed by late `FAILED`), and `Events` column displays `INITIATE_REQ, INITIATE_TIMEOUT, WEBHOOK_SUCCESS, DUPLICATE_CALLBACK_IGNORED, WEBHOOK_IGNORED_ALREADY_SUCCEEDED`!
   - Switch back to `FINANCE_ADMIN` -> **Finance & Simulator Ops** -> click **Reset Normal** when done.

### Step 4: Inspect PostgreSQL, RabbitMQ & MinIO Directly

```powershell
# Inspect payment intents, transactions & outbox inside payment schema
docker exec -it pariksha-postgres psql -U svc_payment -d pariksha_hub -c "SELECT id, status, amount_paise, idempotency_key FROM payment_intents;"
docker exec -it pariksha-postgres psql -U svc_payment -d pariksha_hub -c "SELECT payment_intent_id, event_type, gateway_tx_id FROM payment_transactions ORDER BY received_at;"
docker exec -it pariksha-postgres psql -U svc_payment -d pariksha_hub -c "SELECT event_type, status, idempotency_key FROM outbox_events;"

# Inspect applications & processed_events inside application schema
docker exec -it pariksha-postgres psql -U svc_application -d pariksha_hub -c "SELECT application_number, status, calculated_fee_paise, payment_intent_id FROM applications;"
docker exec -it pariksha-postgres psql -U svc_application -d pariksha_hub -c "SELECT event_id, consumer_group, event_type FROM processed_events;"
```

- **MinIO (`http://localhost:9001`):** Open `pariksha-docs` bucket -> browse `candidates/<uuid>/photo-v1.png` and `docs/`.
- **RabbitMQ (`http://localhost:15672`):** Check `candidate-exam.payment.q` under vhost `/pariksha`.

---

## 4. Interview Defense Brief (Phase 2 Mastery)

1. **Q: Why use a partial unique index `WHERE status IN ('INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED')` instead of a plain `UNIQUE(application_id)`?**  
   _Answer:_ A plain unique constraint prevents a candidate from ever retrying if their first payment legitimately failed (e.g., bank 503 outage). A partial unique index blocks concurrent duplicate charges and second payments after success, while still letting a `FAILED` payment attempt be retried cleanly.
2. **Q: Why hold `SELECT ... FOR UPDATE` inside the webhook handler instead of just relying on `gateway_tx_id UNIQUE`?**  
   _Answer:_ Gateways sometimes assign different `gateway_tx_id`s across retry webhooks or send a delayed `FAILED` callback after `SUCCEEDED`. `gateway_tx_id UNIQUE` stops exact-tx duplicates, while `FOR UPDATE` serializes concurrent callbacks for the same `payment_intent` so our monotonic state check (`if status === 'SUCCEEDED' -> no-op`) has zero race conditions.
3. **Q: Why not call `payment-gateway` inside the same database transaction that creates `payment_intent`?**  
   _Answer:_ Holding a PostgreSQL transaction/connection open across a slow or timing-out external HTTP call exhausts DB connection pools under load. Instead, we persist `INITIATED` and commit _first_, call the gateway outside the transaction, then persist `PENDING_GATEWAY` (or `FAILED`) in a short second transaction.
