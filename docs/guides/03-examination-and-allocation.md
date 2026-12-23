# Examination & Allocation — Operations Guide

Welcome to your **Phase 3 Handover Guide** covering Examination Network Setup, Immutable Input Snapshots, Deterministic Two-Pass Allocation (`backend/workers/allocation-worker`), Worker Crash Recovery, Centre Cancellation Feasibility (`409 CAPACITY_SHORTFALL_EXCEPTION`), and **Scenarios 2 & 3**.

---

## 1. Exact Change Manifest (What Was Built)

### Prisma Schema & Migration (`svc_examination`)

- [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/prisma/examination/schema.prisma) + [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/prisma/examination/migrations/202612220001_init_examination/migration.sql):
  - `districts` (30 districts with circular `adjacency_order`), `exam_centres`, `exam_shifts` (`SHIFT-1..3` across 2 days)
  - `centre_shift_capacities` with PostgreSQL `CHECK` constraints guaranteeing `allocated_accessible <= accessible_capacity` and `(allocated_general + allocated_accessible) <= total_capacity`
  - `eligible_candidates`, `allocation_input_snapshots`, `allocation_snapshot_items`
  - `allocation_runs` (batch checkpoint cursor `last_processed_index`, `last_application_id`, `output_result_hash`)
  - `allocations` with partial unique indexes `uq_one_active_allocation_per_app` and `uq_active_seat_per_centre_shift`
  - `capacity_exceptions`, plus `outbox_events`, `processed_events`, and append-only `audit_logs`

### Backend Services, Worker & Contracts

- `@pariksha/contracts`: [examination.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/examination.ts) & [application-payment.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/application-payment.ts) (30 districts `DIST-01..DIST-30`, examination events)
- `@pariksha/allocation-worker`: [allocator.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/allocation-worker/src/allocator.ts), [worker.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/allocation-worker/src/worker.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/allocation-worker/src/index.ts)
- `@pariksha/candidate-exam-service` (`examination` module):
  - [service.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/examination/service.ts) (`seedNetwork`, `seedEligibleCandidates`, `createInitialAllocationRun`, `cancelCentre`, `retryCapacityException`, `handleExaminationEligibilityEvent`, `syncConfirmedApplications`)
  - [router.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/examination/router.ts) (`/api/v1/admin/exam/*`, `/api/v1/candidates/:candidateId/allocation`)
  - [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/index.ts) (RabbitMQ consumer on `examination.eligibility.q` + startup backfill for `PAYMENT_CONFIRMED` applications)
- `@pariksha/api-gateway`: [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts) & [proxy.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/proxy.ts) (`/api/v1/admin/exam` proxy with `120s` timeout)

### Frontend UI (`frontend`)

- [ExamAdminTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/examination/ExamAdminPanel.tsx) — Network setup, synthetic candidate seeder, trigger & inspect allocation runs, centre cancellation & `409` shortfall resolution workflow
- [CandidatePortal.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/candidate/CandidatePortal.tsx) — Section `5. Examination Centre & Shift Allocation` showing active centre, shift, seat number, and `v1 -> v2` history
- [App.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/app/App.tsx) — Added **Exam Admin & Allocation** navigation tab

### Automated Tests

- Unit & Property Tests: [deterministic-allocator.test.ts](file:///d:/Projects/Pariksha-Hub/tests/unit/examination/deterministic-allocator.test.ts) (`100` `fast-check` randomized invariant checks)
- Integration Test: [examination-allocation.integration.test.ts](file:///d:/Projects/Pariksha-Hub/tests/integration/examination/examination-allocation.integration.test.ts)
- Scenario Runners: [scenario-02-900k-allocation.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-02-900k-allocation.test.ts) & [scenario-03-centre-cancellation.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-03-centre-cancellation.test.ts)

---

## 2. How Phase 3 Works Internally

1. **Out-of-Order Eligibility Projection + Startup Backfill:**
   `candidate-exam-service` subscribes `examination.eligibility.q` to both `application.submitted` and `payment.succeeded`. Regardless of which arrives first, `ON CONFLICT (application_id) DO UPDATE` merges district preferences/accessibility flags cleanly (`is_eligible = is_eligible OR EXCLUDED.is_eligible`). At startup, `syncConfirmedApplications` also reconciles any `PAYMENT_CONFIRMED` applications created before `examination.eligibility.q` was bound (like Phase 2 registrations).
2. **Immutable Snapshot & Guarded Trigger:**
   Clicking **Trigger Allocation Run** acquires `pg_advisory_xact_lock(7103001)` (rejecting concurrent initial runs with `409 ALLOCATION_RUN_ALREADY_ACTIVE`), freezes eligible unallocated candidates in SQL sorted strictly by `(requires_accessible DESC, submitted_at ASC, application_number ASC, application_id ASC)`, computes a 10,000-row chunked Merkle `snapshot_hash`, and enqueues `examination.allocation.run_requested` in `examination.outbox_events`.
3. **Checkpointed Worker Batches & O(1) Cursor Amortized Allocation:**
   `allocation-worker` loads open capacities, allocates deterministic two-pass seats (`requiresAccessible` first, then `pref1 -> pref2 -> pref3 -> circular adjacency -> any active slot`) using O(1)-amortized slot cursors so even 900,000 candidates finish in seconds, persists 5,000-row `UNNEST` batches transactionally with `last_processed_index` checkpoints (so crashes resume seamlessly from `last_processed_index`), and finalizes with a 128-bucket SQL Merkle validation hash (`output_result_hash`).
4. **Centre Cancellation Feasibility & Shortfall Halting:**
   `cancelCentre` marks the centre `CANCELLED` (`is_active = FALSE`) and runs an in-transaction dry run over remaining active slots.
   - If capacity is **insufficient**, existing allocations become `SUSPENDED_CAPACITY_SHORTFALL`, a `capacity_exceptions` record is persisted, and the API returns **`409 CAPACITY_SHORTFALL_EXCEPTION`** with exact shortfalls. Once an admin adds a relief centre and clicks **Retry Reallocation**, only the suspended cohort moves to `v2` seats (`REALLOCATED` marks `v1` historical rows).
   - If capacity is **sufficient**, `v1` rows are marked `REALLOCATED` and `INCREMENTAL_REALLOCATION` moves only affected candidates to `v2` without touching any other centre.

---

## 3. Hands-On Manual Testing Playbook

### Step 1: Start Stack Cleanly

```powershell
cd d:\Projects\Pariksha-Hub
pnpm dev
```

_(Watch the console logs for `Synchronized PAYMENT_CONFIRMED applications into examination` — your `haneesh.palagulla@gmail.com` / `PH2026-000009` application is automatically marked eligible.)_

### Step 2: Allocate Your Candidate & Verify Live Seat Assignment

Open **http://localhost:5173**:

1. Switch **Dev Role Switch** in header to **`EXAM_ADMIN`** (or `SUPER_ADMIN`) -> click **Exam Admin & Allocation** in the sidebar.
2. Notice **Eligible Candidates** shows your synced candidate (`PH2026-000009`).
3. Leave defaults (`6` Districts, `2` Centres/District, `50` Total Cap/Slot -> `1,800` seats total) and click **Seed Network**.
4. Click **Trigger Allocation Run** -> wait 1 second and click **Refresh** -> run transitions to **`COMPLETED`** with a deterministic `output_result_hash`.
5. Log in as `haneesh.palagulla@gmail.com` (in **Candidate Portal** tab) -> scroll to **`5. Examination Centre & Shift Allocation`** -> confirm **`ACTIVE` (`v1`)** seat, centre code, district, shift date/time, and seat number appear!

### Step 3: Test Scenario 3 (`409 CAPACITY_SHORTFALL_EXCEPTION` -> Relief Centre -> `v2` Reallocation)

1. Switch back to **`EXAM_ADMIN`** -> **Exam Admin & Allocation**.
2. Click **Seed Synthetic Candidates** (or configure tight capacity e.g. `1` district, `1` centre, `5` capacity, seed `5` candidates, allocate), then click **Cancel Centre** on the centre holding candidates when remaining capacity is `0`:
   - Observe **`409 CAPACITY_SHORTFALL_EXCEPTION`** banner and **`Open Capacity Exceptions` = `1`**!
3. Add a relief centre in that district using **Add Relief Centre**, then click **Retry Reallocation** on the open exception:
   - Observe exception status transitions to **`RESOLVED`**, and affected candidates automatically receive **`v2` (`ACTIVE`)** seats while `v1` history reads `REALLOCATED`!

_(Optional: To run the 900,000-row PostgreSQL stress variant locally, stop `pnpm dev` first and run `$env:SCENARIO2_DB_SCALE='FULL'; pnpm test:scenarios`.)_

---

## 4. Interview Defense Q&As

- **Q: Why freeze `allocation_snapshot_items` instead of letting `allocation-worker` query `eligible_candidates` directly while allocating?**
  Because new late-arriving payments would mutate the candidate set mid-run or between re-runs, breaking determinism. Freezing an immutable snapshot with a Merkle `snapshot_hash` ensures that any retry after a worker crash—or any independent verification re-run—processes the exact same canonical sequence.
- **Q: How do you guarantee `total_capacity` and `accessible_capacity` are never exceeded even under concurrent bugs?**
  Defense in depth: (1) Deterministic cursor allocator checks bounds in memory, (2) SQL batch update mutates `centre_shift_capacities`, and (3) PostgreSQL `CHECK` constraints (`(allocated_general + allocated_accessible) <= total_capacity`, `allocated_accessible <= accessible_capacity`) abort any transaction that violates capacity at the storage engine boundary.
- **Q: If `allocation-worker` crashes after writing 50,000 out of 300,000 rows, what happens on restart?**
  Each 5,000-row batch commits atomically alongside `last_processed_index`. On redelivery, the worker resumes strictly at `seq_index >= last_processed_index`, and if any batch is retried due to a crash right before commit, `uq_one_active_allocation_per_app` and `CHECK` constraints keep PostgreSQL strictly consistent.
