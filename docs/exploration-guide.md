# ParikshaHub — Complete Feature Exploration Guide

A hands-on tour through every feature, role dashboard, distributed-systems invariant, failure simulator, and automated scenario in **ParikshaHub**.

---

## 1. Quick Startup (Clean Run)

```powershell
# 1. Start PostgreSQL, Redis, RabbitMQ, MinIO, Prometheus, Grafana
docker compose up -d
docker compose ps

# 2. Deploy all schema migrations (idempotent)
pnpm db:migrate

# 3. Build & start all services, workers, simulators, and Web UI
pnpm build
pnpm dev
```

| Component                     | URL / Port                                    | Schema / Role                                               |
| :---------------------------- | :-------------------------------------------- | :---------------------------------------------------------- |
| **Web Console**               | http://localhost:5173                         | 9-Tab Role-Based UI                                         |
| **API Gateway**               | http://localhost:4000                         | RS256 JWT, RBAC, BOLA, Rate Limit, Proxy                    |
| **Candidate & Exam Service**  | http://localhost:4001                         | `application`, `examination`, `admit_card`                  |
| **Payment Service**           | http://localhost:4002                         | `payment` (`objection.upheld` refund consumer)              |
| **Evaluation Service**        | http://localhost:4003                         | `scanning`, `scoring`                                       |
| **Result Service**            | http://localhost:4004                         | `result` (independent CQRS read model)                      |
| **Notification Service**      | http://localhost:4005                         | `notification`                                              |
| **Payment Gateway Simulator** | http://localhost:4101                         | Timeouts, outages, duplicate/delayed/late-fail callbacks    |
| **Scanning Hub Simulator**    | http://localhost:4102                         | Chunk faults, duplicate replay, corrupt/unreadable payloads |
| **Notification Simulator**    | http://localhost:4103                         | SMS (`100/s`, `2%` silent drop), WhatsApp, 40 dept webhooks |
| **PostgreSQL**                | `localhost:5433` (`pariksha_hub`)             | 8 isolated schemas (`svc_<domain>` roles)                   |
| **RabbitMQ Management**       | http://localhost:15672                        | Topic exchange `pariksha.events` + retry/DLQ topology       |
| **MinIO Console**             | http://localhost:9001                         | `pariksha-docs`, `pariksha-cards`, `pariksha-sheets`        |
| **Prometheus / Grafana**      | http://localhost:9090 / http://localhost:3001 | Metrics & provisioned overview dashboard                    |

---

## 2. End-to-End Walkthrough Across All 9 UI Tabs

Use **Dev Role Switch** in the top-right header to switch roles live and explore each feature in lifecycle order:

### A. `Infra & RBAC Workbench`

- Inspect live readiness checks across PostgreSQL, Redis, RabbitMQ, and MinIO.
- Test **8-role RBAC enforcement** and **Candidate BOLA isolation** (`CANDIDATE` accessing another candidate's ID returns `403`).

### B. `Candidate Portal` (`CANDIDATE` Role)

1. **Register / Login:** Credentials stored with `scrypt` + constant-time verification; Gateway signs RS256 JWT.
2. **Profile & Photo Upload:** Save profile (`GEN`/`OBC`/`EWS` = ₹500, `SC`/`ST` = ₹250, `PwD`/Waiver = ₹0) and upload photo/documents directly to MinIO (`pariksha-docs`) with 120s presigned read URLs.
3. **Application Submission:** Choose 3 distinct districts & departments → server calculates fee and emits `application.submitted` via outbox.
4. **Payment & Idempotency:** Click **Pay Now**, then immediately click **Simulate Duplicate Pay Click** → partial unique index (`uq_active_payment_per_ref`) prevents double charging; outbox/RabbitMQ confirms `PAYMENT_CONFIRMED`.
5. **Exam Seat Allocation (Section 5):** Displays assigned centre, district, shift, seat number, and `v1 → v2` history after Exam Admin runs allocation.
6. **Admit Card PDF & Signed QR (Section 6):** Download official A4 **PDF** (streamed binary-safely from MinIO `pariksha-cards`), copy the HMAC-SHA256 **QR token**, and inspect `v1 → v2` card history.

### C. `Finance & Simulator Ops` (`FINANCE_ADMIN` / `SUPER_ADMIN`)

- Click **Load Scenario 1 Preset** (enables `504` timeout, duplicate callbacks, delayed callback, and late reversed `FAILED` callback).
- Register and pay as a second candidate in **Candidate Portal** → watch `202 PENDING_GATEWAY` settle cleanly to **`SUCCEEDED`** without regressing on the late `FAILED` callback!
- Click **Reset Normal** when finished.

### D. `Exam Admin & Allocation` (`EXAM_ADMIN` / `SUPER_ADMIN`)

1. Click **Seed Centres & Shifts** first (note: **Freeze Snapshot & Run Allocation** stays disabled until active seats > `0` to prevent `409 NO_ACTIVE_CENTRES`).
2. _(Optional)_ Click **Seed Eligible Candidates** to bulk-insert synthetic candidates.
3. Click **Freeze Snapshot & Run Allocation** → **Refresh** to watch `allocation-worker` complete with a deterministic Merkle `Output Result Hash` (`pg_advisory_xact_lock` prevents duplicate active `FULL_INITIAL` triggers).
4. **Test Scenario 3 (Centre Cancellation & Shortfall):** Cancel a centre holding active candidates. If spare compatible capacity is insufficient, observe **`409 CAPACITY_SHORTFALL_EXCEPTION`** and an open exception record; add a relief centre and click **Retry Reallocation** to move only the affected cohort to `v2`.

### E. `Admit Cards & QR Ops` (`EXAM_ADMIN` / `SCANNING_OPERATOR`)

1. Click **Generate Pending Admit Cards** → **Refresh** to watch `admit-card-worker` render PDFs + QR PNGs into MinIO.
2. Paste a candidate's copied QR token into **Verify QR** → confirms **`VALID`** (`Source: POSTGRESQL`). Tamper with 1 character → **`INVALID_QR_SIGNATURE`**.
3. **Test Scenario 5 Live:** Upload a **new photo** as that candidate in **Candidate Portal** → watch an **`URGENT_PHOTO` (`URGENT (10)`)** job run on `admit-card.urgent.q`, flipping the old `v1` QR to **`INVALID (PHOTO_UPDATED)`** while the new `v2` QR is **`VALID`**.

### F. `Scanning & Attendance` (`SCANNING_OPERATOR` / `EXAM_ADMIN` / `EVALUATION_OFFICER`)

1. Click **Simulate Mixed Fault Batch** → **Refresh** to see `1` valid sheet ingested, `1` unreadable sheet, and `1` corrupt file isolated per-sheet without blocking the batch (`COMPLETED_WITH_REVIEW`).
2. Resolve `OPEN` items in **Manual Review Queue** via **Accept (Manual Keying)**.
3. Scroll to **Record Attendance** and click **`Mark PRESENT`** or **`Mark ABSENT`** on each sheet row (emits `attendance.recorded`).
4. Click **Run 3-Way Reconciliation Cutoff**:
   - Returns **`409 DISCREPANCY_REVIEW`** with exact mismatch reasons if attendance is incomplete, sheets differ from `PRESENT`, or manual reviews remain `OPEN`.
   - Returns **`200 RECONCILED_FINAL`** and emits `attendance.shift.reconciled` once all counts match!

### G. `Scoring & Answer Keys` (`EVALUATION_OFFICER` / `EXAM_ADMIN`)

1. Click **Publish Provisional Key & Score** → evaluates sheets using exact integer quarter-points (`+1 / -0.25 / 0 / +1 dropped`) and writes a deterministic Merkle hash.
2. Click **Publish Revised Key & Re-Score** (changes Q1–Q3 to `B`, drops Q4 for `+1` to all) → preserves `v1` history (`is_active = false`) and writes active `v2` scores.

### H. `Results & Merit Ops` (`EXAM_ADMIN` / `EVALUATION_OFFICER`)

1. Click **Draft Normalised Revision** → runs z-score shift normalisation & deterministic merit ranking on independent `result-service` (`:4004`).
2. Click **Publish** before `SHIFT-1` is reconciled → blocked with **`409 ATTENDANCE_NOT_RECONCILED`**!
3. Click **Delete & Rebuild Merit** → deletes `result.merit_entries` & `result.result_read_models`, rebuilds strictly from `score_history_snapshots`, and confirms **`exactMatch=true`** with the identical SHA-256 `meritHash` (Scenario 18).

### I. `Notifications & Depts` (`EXAM_ADMIN` / `SUPER_ADMIN`)

1. Review the top throughput cards showing **`900,000` SMS at `100/s` = `150 min`** vs sharded multi-provider pool meeting the `30 min` SLA.
2. Click **Simulate 50 SMS + 2% Drop Fallback** → inspect `SMS DELIVERED`, `SMS FALLBACK_TRIGGERED` (`DLR_MISSING_UNCONFIRMED`), and `WHATSAPP DELIVERED` (zero duplicate SMS sends).
3. Click **Send 40 Dept Webhooks (DEPT-07 Down)** → confirms **`39` departments `DELIVERED`** immediately while **`DEPT-07`** stays isolated in **`RETRY_PENDING` (`HTTP 503`)**.

---

## 3. Running All 18 Automated Scenarios & Load Tests

Stop `pnpm dev` first (so dev workers do not compete with test `TRUNCATE` resets), then run:

```powershell
# Fast unit + fast-check property tests (10 files, 26 tests)
pnpm test:unit

# Live Postgres/Redis/RabbitMQ/MinIO integration suite
pnpm test:integration

# All 18 distributed-system failure scenarios
pnpm test:scenarios

# Optional full-scale stress modes
$env:SCENARIO2_DB_SCALE='FULL'; pnpm exec vitest run --project scenarios tests/scenarios/scenario-02-900k-allocation.test.ts
$env:SCENARIO11_SCALE='FULL'; pnpm exec vitest run --project scenarios tests/scenarios/scenario-11-rescore-crash.test.ts
```

Run the k6 result-lookup benchmark (`556 req/s` = 2M lookups/hr) against live `pnpm dev` when `k6` is installed:

```powershell
k6 run -e BASE_URL=http://localhost:4000 -e TOKEN=<candidate_jwt> -e CANDIDATE_ID=<uuid> tests/load/result-lookups.k6.js
```

---

## 4. Direct Infrastructure Inspection Tips

- **RabbitMQ Queues & DLQs:** Open http://localhost:15672 → _Queues_ → inspect `examination.*`, `admit-card.urgent.q`, `admit-card.bulk.q`, `scanning.batch.ingest.q`, `scoring.jobs.q`, `result.reconciliation.q`, `notification.results.q`, `payment.objection-refund.q`, and their `.retry.*` / `.dlq` companions.
- **MinIO Buckets:** Open http://localhost:9001 → browse `pariksha-docs` (candidate photos/docs), `pariksha-cards` (generated PDF admit cards), and `pariksha-sheets` (scanned OMR chunks/images).
- **PostgreSQL Invariants & Outbox:**
  ```powershell
  docker exec pariksha-postgres psql -U pariksha_admin -d pariksha_hub -c "\dn"
  docker exec pariksha-postgres psql -U pariksha_admin -d pariksha_hub -c "SELECT event_type, status, count(*) FROM application.outbox_events GROUP BY 1, 2;"
  ```

---

## 5. Deep-Dive Module Guides & Verification Reports

- Guides: [01-foundation-and-security.md](file:///d:/Projects/Pariksha-Hub/docs/guides/01-foundation-and-security.md) · [02-application-and-payment.md](file:///d:/Projects/Pariksha-Hub/docs/guides/02-application-and-payment.md) · [03-examination-and-allocation.md](file:///d:/Projects/Pariksha-Hub/docs/guides/03-examination-and-allocation.md) · [04-admit-cards-and-qr.md](file:///d:/Projects/Pariksha-Hub/docs/guides/04-admit-cards-and-qr.md) · [05-scanning-and-attendance.md](file:///d:/Projects/Pariksha-Hub/docs/guides/05-scanning-and-attendance.md) · [06-scoring-and-objections.md](file:///d:/Projects/Pariksha-Hub/docs/guides/06-scoring-and-objections.md) · [07-results-and-merit.md](file:///d:/Projects/Pariksha-Hub/docs/guides/07-results-and-merit.md) · [08-notifications-and-departments.md](file:///d:/Projects/Pariksha-Hub/docs/guides/08-notifications-and-departments.md) · [09-schema-evolution-and-load-testing.md](file:///d:/Projects/Pariksha-Hub/docs/guides/09-schema-evolution-and-load-testing.md)
- Verification: [01-foundation-and-security.md](file:///d:/Projects/Pariksha-Hub/docs/verification/01-foundation-and-security.md) · [02-application-and-payment.md](file:///d:/Projects/Pariksha-Hub/docs/verification/02-application-and-payment.md) · [03-examination-and-allocation.md](file:///d:/Projects/Pariksha-Hub/docs/verification/03-examination-and-allocation.md) · [04-admit-cards-and-qr.md](file:///d:/Projects/Pariksha-Hub/docs/verification/04-admit-cards-and-qr.md) · [05-scanning-and-attendance.md](file:///d:/Projects/Pariksha-Hub/docs/verification/05-scanning-and-attendance.md) · [06-scoring-and-objections.md](file:///d:/Projects/Pariksha-Hub/docs/verification/06-scoring-and-objections.md) · [07-results-and-merit.md](file:///d:/Projects/Pariksha-Hub/docs/verification/07-results-and-merit.md) · [08-notifications-and-departments.md](file:///d:/Projects/Pariksha-Hub/docs/verification/08-notifications-and-departments.md) · [09-schema-evolution-and-load-testing.md](file:///d:/Projects/Pariksha-Hub/docs/verification/09-schema-evolution-and-load-testing.md)
