# Unified Verification Report — Restructured Platform & All 18 Scenarios

> **Last Verified:** 2026-12-23
> **Layout:** Production `frontend/` & `backend/` monorepo (zero `phase-*` labels in folders, code, UI, tests, or workspace names)
> **Overall Status:** **PASSED (Install, Prisma Generate, Build, Typecheck, Lint, Format, 10/10 Unit, 5/5 Live Integration, and 18/18 Scenario Suites All Green in One Unified Pass)**

## 1. Executed Checks

| Check                   | Command                 | Observed Result                                     | Duration |
| :---------------------- | :---------------------- | :-------------------------------------------------- | :------- |
| Workspace Install       | `pnpm install`          | **PASSED** (`exit 0`)                               | `16.6s`  |
| Prisma Generate         | `pnpm db:generate`      | **PASSED** (`exit 0`, all 8 schemas)                | —        |
| Build                   | `pnpm build`            | **PASSED** (`exit 0`, `frontend` + all `backend/*`) | —        |
| Typecheck               | `pnpm typecheck`        | **PASSED** (`exit 0`)                               | —        |
| Lint                    | `pnpm lint`             | **PASSED** (`exit 0`, 0 errors/warnings)            | —        |
| Format Check            | `pnpm format:check`     | **PASSED** (`exit 0`)                               | —        |
| Unit & Property Tests   | `pnpm test:unit`        | **PASSED** (`10 files, 26/26 tests`)                | `20.52s` |
| Live Integration Suite  | `pnpm test:integration` | **PASSED** (`5 files, 7/7 tests`)                   | `12.53s` |
| All 18 Scenario Runners | `pnpm test:scenarios`   | **PASSED** (`18 files, 19/19 tests`)                | `69.46s` |

## 2. Complete 18-Scenario Run Timings (Single Uninterrupted Run)

| #   | Scenario File                                | Result                                                | Observed Time                    |
| :-- | :------------------------------------------- | :---------------------------------------------------- | :------------------------------- |
| 1   | `scenario-01-payment-failures.test.ts`       | **PASSED**                                            | `1822ms`                         |
| 2   | `scenario-02-900k-allocation.test.ts`        | **PASSED** (2 tests: `900k` in-mem + `MEDIUM=50k` DB) | `5288ms` + `33968ms` (`39258ms`) |
| 3   | `scenario-03-centre-cancellation.test.ts`    | **PASSED**                                            | `380ms`                          |
| 4   | `scenario-04-admit-card-crash.test.ts`       | **PASSED**                                            | `728ms`                          |
| 5   | `scenario-05-urgent-photo-regen.test.ts`     | **PASSED**                                            | `359ms`                          |
| 6   | `scenario-06-concurrent-downloads.test.ts`   | **PASSED**                                            | `844ms`                          |
| 7   | `scenario-07-resumable-upload.test.ts`       | **PASSED**                                            | `254ms`                          |
| 8   | `scenario-08-unreadable-review.test.ts`      | **PASSED**                                            | `252ms`                          |
| 9   | `scenario-09-12k-objections.test.ts`         | **PASSED**                                            | `1199ms`                         |
| 10  | `scenario-10-revised-answer-key.test.ts`     | **PASSED**                                            | `219ms`                          |
| 11  | `scenario-11-rescore-crash.test.ts`          | **PASSED** (`MEDIUM=20k`)                             | `7294ms`                         |
| 12  | `scenario-12-scheduled-publication.test.ts`  | **PASSED**                                            | `216ms`                          |
| 13  | `scenario-13-sms-drop-fallback.test.ts`      | **PASSED**                                            | `1296ms`                         |
| 14  | `scenario-14-dept-outage-revision.test.ts`   | **PASSED**                                            | `228ms`                          |
| 15  | `scenario-15-late-attendance.test.ts`        | **PASSED**                                            | `259ms`                          |
| 16  | `scenario-16-corrupt-images.test.ts`         | **PASSED**                                            | `256ms`                          |
| 17  | `scenario-17-event-schema-evolution.test.ts` | **PASSED**                                            | `5ms`                            |
| 18  | `scenario-18-rebuild-merit.test.ts`          | **PASSED**                                            | `220ms`                          |

## 3. Remaining Optional Benchmarks / Tooling

- `tests/load/result-lookups.k6.js` (`556 req/s` = 2M lookups/hr target) is ready to run with the `k6` CLI against live `pnpm dev`.
- `SCENARIO2_DB_SCALE=FULL` (`900,000` DB rows) and `SCENARIO11_SCALE=FULL` (`300,000` DB rows) are opt-in stress modes.
- Playwright browser E2E suite is not yet added.
