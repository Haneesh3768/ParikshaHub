# Results & Merit — Operations Guide

Welcome to your **Phase 7 Handover Guide** covering the independent **`backend/services/result-service`** (`port 4004`, `result` schema / `svc_result`), Shift-Wise Normalisation, Deterministic Merit Ranking, Reconciliation & Scheduled Publication Gates, Redis Cache-Aside with PostgreSQL Authority, and **Scenarios 12 & 18**.

---

## 1. Exact Change Manifest

- **Normalisation Math:** [result.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/result.ts) (`computeNormalisedMeritList`)
- **Prisma Schema & Migration (`svc_result`):** [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/result-service/prisma/schema.prisma), [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/result-service/prisma/migrations/202612220001_init_result/migration.sql)
- **Independent Service (`port 4004`):** [result-engine.ts](file:///d:/Projects/Pariksha-Hub/backend/services/result-service/src/result-engine.ts), [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/result-service/src/app.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/result-service/src/index.ts)
- **Gateway & UI:** `/api/v1/candidates/:candidateId/result` & `/api/v1/admin/results` proxies in [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts), [ResultOpsTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/results/ResultsMeritPanel.tsx), [App.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/app/App.tsx)
- **Tests:** [normalisation-merit.test.ts](file:///d:/Projects/Pariksha-Hub/tests/unit/results/normalisation-merit.test.ts), [scenario-12-scheduled-publication.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-12-scheduled-publication.test.ts), [scenario-18-rebuild-merit.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-18-rebuild-merit.test.ts)

---

## 2. How to Test Phase 7 Manually

1. Restart **`pnpm dev`** (boots `result-service :4004`).
2. Open **http://localhost:5173** → switch Dev Role to **`EXAM_ADMIN`** → click **Results & Merit Ops**.
3. Click **Draft Normalised Revision** → inspect the ranked merit entries and `meritHash`.
4. Click **Publish** before `SHIFT-1` is reconciled → observe **`409 ATTENDANCE_NOT_RECONCILED`** (publication gate working!).
5. Click **Delete & Rebuild Merit** → observe `exactMatch=true` with the **identical SHA-256 `meritHash`** (Scenario 18 live!).
