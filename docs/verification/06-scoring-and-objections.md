# Scoring & Objections Verification Report

> **Last Verified:** 2026-12-22
> **Overall Phase 6 Gate Status:** **PASSED (Migrations, Build, Typecheck, Lint, Unit Tests, and Scenarios 9, 10, 11, 15 All Passed)**

## 1. Executed & Passing Checks

| Check                    | Command                                                                                       | Observed Result                              | Scope                                                                                                                                                                                             |
| :----------------------- | :-------------------------------------------------------------------------------------------- | :------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Prisma Generate & Deploy | `pnpm --filter @pariksha/evaluation-service prisma:generate:scoring && prisma:deploy:scoring` | **PASSED** (`exit 0`, `186ms` generate)      | `202612220001_init_scoring` deployed to `svc_scoring` (`scoring` schema, `uq_one_active_score_per_app`)                                                                                           |
| Build, Typecheck & Lint  | `pnpm build`, `pnpm typecheck`, `pnpm lint`                                                   | **PASSED** (`exit 0`)                        | All workspaces incl. `backend/workers/scoring-worker`, `evaluation-service`, `frontend`                                                                                                           |
| Unit Tests               | `pnpm test:unit`                                                                              | **PASSED** (`8 files, 23/23 tests`, `8.58s`) | Exact `+1 / -0.25 / 0 / +1 dropped` quarter-point arithmetic verified                                                                                                                             |
| Scenario 9               | `scenario-09-12k-objections.test.ts`                                                          | **PASSED** (`1/1`, `1056ms`)                 | `12,000` objections submitted (500 dupes ignored), `2,400` upheld / `9,600` rejected, `2,400` exact-once `objection.upheld` outbox events (`0` dupes on repeat adjudication)                      |
| Scenario 10              | `scenario-10-revised-answer-key.test.ts`                                                      | **PASSED** (`1/1`, `193ms`)                  | `v2` revised key changes Q1–Q3 & drops Q4 (`+1` incl. blank); `50/50` scores move `0.00 -> 4.75`, `v1` history preserved (`is_active = false`)                                                    |
| Scenario 11              | `scenario-11-rescore-crash.test.ts`                                                           | **PASSED** (`1/1`, `5415ms`)                 | `MEDIUM` (`20,000` sheets; opt-in `SCENARIO11_SCALE=FULL` for `300,000`): crash after `2/4` batches (`10,000` processed), resumes from `last_seq_cursor`, `output_hash` matches uninterrupted run |
| Scenario 15              | `scenario-15-late-attendance.test.ts`                                                         | **PASSED** (`1/1`, `369ms`)                  | Sheets ingested before attendance held as `PENDING_ATTENDANCE`; late `ABSENT` flips score to `FLAGGED_ABSENT`, late `PRESENT` flips to `SCORED`                                                   |

## 2. Notes & Limitations

- Scenario 11 defaults to `MEDIUM` (`20,000` sheets) for fast local runs; set `$env:SCENARIO11_SCALE='FULL'` to benchmark `300,000` sheets.
- `objection.upheld` outbox deduplication is proven in `scoring.outbox_events` (`UNIQUE(event_type, idempotency_key)`); end-to-end RabbitMQ wiring into `payment-service`'s `processRefundOnce` consumer can be exercised once `payment-service` binds `payment.objection-refund.q`.
