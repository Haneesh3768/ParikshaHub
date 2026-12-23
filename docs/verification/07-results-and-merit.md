# Results & Merit Verification Report

> **Last Verified:** 2026-12-23
> **Overall Phase 7 Gate Status:** **PASSED (Migrations, Build, Typecheck, Lint, Format, Unit Tests, and Scenarios 12 & 18 All Passed)**

## 1. Executed & Passing Checks

| Check                    | Command                                                                   | Observed Result                               | Scope                                                                                                                                                                                                        |
| :----------------------- | :------------------------------------------------------------------------ | :-------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prisma Generate & Deploy | `pnpm --filter @pariksha/result-service prisma:generate && prisma:deploy` | **PASSED** (`exit 0`, `363ms` generate)       | `202612220001_init_result` deployed to `svc_result` (`result` schema)                                                                                                                                        |
| Build, Typecheck & Lint  | `pnpm build`, `pnpm typecheck`, `pnpm lint`                               | **PASSED** (`exit 0`)                         | All workspaces incl. independent `backend/services/result-service` (`port 4004`) and `frontend`                                                                                                              |
| Unit Tests               | `pnpm test:unit`                                                          | **PASSED** (`9 files, 24/24 tests`, `13.84s`) | Includes Phase 7 z-score shift normalisation, deterministic tie-breaking, zero-variance guard & shuffled-input identical `meritHash`                                                                         |
| Scenario 12              | `scenario-12-scheduled-publication.test.ts`                               | **PASSED** (`1/1`, `209ms`)                   | Unreconciled shift blocked (`409`), 1 min pre-schedule blocked (`403`) & hidden (`404`), exact-minute publish succeeds, Redis hit + Redis flush fallback to PostgreSQL independently of `evaluation-service` |
| Scenario 18              | `scenario-18-rebuild-merit.test.ts`                                       | **PASSED** (`1/1`, `233ms`)                   | `100` candidates across `SHIFT-1`/`SHIFT-2`; deleted `merit_entries` & `result_read_models`, rebuilt from `score_history_snapshots` + `normalisation_rules` with byte-for-byte identical `meritHash`         |
