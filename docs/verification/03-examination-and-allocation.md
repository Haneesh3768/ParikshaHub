# Examination & Allocation Verification Report

> **Last Verified:** 2026-12-22
> **Overall Phase 3 Gate Status:** **PASSED (Migrations, Build, Typecheck, Lint, Format, Unit + Property Tests, Live Integration Tests, and Scenarios 1–3 All Passed)**

## 1. Executed & Passing Checks

| Check             | Command                      | Observed Result                     | Scope                                                                                                                                                                                                        |
| :---------------- | :--------------------------- | :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prisma Generate   | `pnpm db:generate`           | **PASSED** (`exit 0`)               | `application`, `examination`, and `payment` isolated Prisma clients (`v6.19.3`)                                                                                                                              |
| Prisma Migrations | `pnpm db:migrate`            | **PASSED** (`exit 0`)               | `202612220001_init_examination` deployed to `svc_examination` (`examination` schema)                                                                                                                         |
| Build & Typecheck | `pnpm build` & `typecheck`   | **PASSED** (`exit 0`)               | All packages, `api-gateway`, `candidate-exam-service`, `payment-service`, `allocation-worker`, `backend/simulators/payment-gateway`, `frontend`                                                              |
| Lint & Format     | `pnpm lint` & `format:check` | **PASSED** (`exit 0`)               | Zero errors, zero formatting drift                                                                                                                                                                           |
| Unit & Properties | `pnpm test:unit`             | **PASSED** (`6 files, 18/18 tests`) | Phase 1 (12) + Phase 2 (4) + Phase 3 (2): deterministic tie-breaking + **100 `fast-check` randomized invariant runs** (`0` overbookings, `0` accessible violations, identical shuffled hashes)               |
| Integration Tests | `pnpm test:integration`      | **PASSED** (`3 files, 5/5 tests`)   | Live PG/Redis/RMQ/MinIO: out-of-order `application.submitted` + `payment.succeeded`, worker crash at 80/150 & resume, capacity `CHECK` constraint rejection, `409 CAPACITY_SHORTFALL_EXCEPTION`, relief `v2` |
| Scenario Runners  | `pnpm test:scenarios`        | **PASSED** (`3 files, 4/4 tests`)   | Scenario 1 (`1884ms`), **Scenario 2** (`900,000` in-memory `6492ms` + shuffled repeat hash match; DB Scale=`MEDIUM (50000)` `snapshotMs=2280`, `run1Ms=8650`, `run2Ms=8310`), **Scenario 3** (`348ms`)       |

## 2. Issues Diagnosed & Resolved During Phase 3

1. **Vitest 3 File Parallelism (`vitest.config.ts`):** Moved `fileParallelism: false` to root `test` config because Vitest 3 ignores it inside `projects`, preventing cross-file PostgreSQL `TRUNCATE` races between integration and scenario files.
2. **900k Snapshot / Validation Scalability:** Replaced single-row `string_agg` and multi-hundred-thousand-row TCP joins with 10,000-row chunked SQL bucket hashing (snapshot) and 128-bucket SQL Merkle validation hashing (worker validation).
3. **`502 Bad Gateway` on Large Snapshots + Duplicate Initial Runs:** Increased `api-gateway` proxy timeout (`60s` default, `120s` for `/api/v1/admin/exam`) and serialized `createInitialAllocationRun` via `pg_advisory_xact_lock(7103001)` returning `409 ALLOCATION_RUN_ALREADY_ACTIVE` if a `FULL_INITIAL` run is already `PENDING` or `RUNNING`.
4. **Phase 2 -> Phase 3 Eligibility Backfill:** Candidates whose payment confirmed before `examination.eligibility.q` existed lacked rows in `examination.eligible_candidates`. Added idempotent startup projection (`syncConfirmedApplications`) in `candidate-exam-service` reading confirmed applications via `appPool` and projecting into `examPool`.
