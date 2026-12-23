# Notifications & Departments Verification Report

> **Last Verified:** 2026-12-23
> **Overall Phase 8 Gate Status:** **PASSED (Migrations, Build, Typecheck, Lint, Unit Tests, and Scenarios 13 & 14 All Passed)**

## 1. Executed & Passing Checks

| Check                    | Command                                                                         | Observed Result                                | Scope                                                                                                                                                                |
| :----------------------- | :------------------------------------------------------------------------------ | :--------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prisma Generate & Deploy | `pnpm --filter @pariksha/notification-service prisma:generate && prisma:deploy` | **PASSED** (`exit 0`, `197ms` generate)        | `202612220001_init_notification` deployed to `svc_notification` (`notification` schema, `UNIQUE(candidate_id, revision_number, channel)`)                            |
| Build, Typecheck & Lint  | `pnpm build`, `pnpm typecheck`, `pnpm lint`                                     | **PASSED** (`exit 0`)                          | All workspaces incl. `backend/services/notification-service` (`port 4005`), `backend/simulators/notification-sim` (`port 4103`), `frontend`                          |
| Unit Tests               | `pnpm test:unit`                                                                | **PASSED** (`10 files, 26/26 tests`, `10.63s`) | Includes Correction #2 (`900,000` SMS @ `100/s` = `150 min`; `5` sharded providers = `30 min`) & Correction #3 (`canResendSameChannel` / `shouldFallbackToWhatsApp`) |
| Scenario 13              | `scenario-13-sms-drop-fallback.test.ts`                                         | **PASSED** (`1/1`, `1550ms`)                   | `250` SMS with deterministic silent drops -> `DLR_MISSING_UNCONFIRMED` -> `FALLBACK_TRIGGERED` -> WhatsApp `DELIVERED`; `100%` coverage, `0` duplicate SMS sends     |
| Scenario 14              | `scenario-14-dept-outage-revision.test.ts`                                      | **PASSED** (`1/1`, `254ms`)                    | `40` departments notified on `v2` revision while `DEPT-07` returns `503` -> `39` `DELIVERED` immediately, `DEPT-07` `RETRY_PENDING`, `40/40` on recovery             |

## 2. Architectural Consolidation Note

- `backend/simulators/notification-sim` (`port 4103`) hosts the SMS (`/sms/*`), WhatsApp (`/whatsapp/*`), and 40 Department webhook (`/departments/:deptCode/webhook`) simulators in one lightweight Express process with independent fault flags to reduce local dev overhead while preserving distinct HTTP vendor contracts.
