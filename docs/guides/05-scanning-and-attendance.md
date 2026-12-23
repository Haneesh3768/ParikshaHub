# Scanning & Attendance — Operations Guide

Welcome to your **Phase 5 Handover Guide** covering `backend/services/evaluation-service` (`port 4003`, `scanning` module), `backend/workers/scanning-worker`, `backend/simulators/scanning-hub` (`port 4102`), Resumable Uploads, Manual Review Isolation, 3-Way Attendance Reconciliation Cutoff, and **Scenarios 7, 8, and 16**.

---

## 1. Exact Change Manifest

- **Prisma Schema & Migration (`svc_scanning`):** [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/prisma/scanning/schema.prisma), [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/prisma/scanning/migrations/202612220001_init_scanning/migration.sql) (`image_sha256 UNIQUE` deduplication, append-only `audit_logs`)
- **Contracts & Config:** [scanning.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/scanning.ts), [env.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/shared-config/src/env.ts)
- **Services, Worker & Simulator:**
  - `backend/services/evaluation-service` (`port 4003`): [service.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/modules/scanning/service.ts), [router.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/modules/scanning/router.ts), [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/app.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/index.ts)
  - `backend/workers/scanning-worker`: [storage.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/scanning-worker/src/storage.ts), [worker.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/scanning-worker/src/worker.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/scanning-worker/src/index.ts)
  - `backend/simulators/scanning-hub` (`port 4102`): [app.ts](file:///d:/Projects/Pariksha-Hub/backend/simulators/scanning-hub/src/app.ts)
- **Gateway & UI:** [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts), [ScanningOpsTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/scanning/ScanningAttendancePanel.tsx), [App.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/app/App.tsx)
- **Tests:** [scanning-rules.test.ts](file:///d:/Projects/Pariksha-Hub/tests/unit/scanning/scanning-rules.test.ts), [scanning-reconciliation.integration.test.ts](file:///d:/Projects/Pariksha-Hub/tests/integration/scanning/scanning-reconciliation.integration.test.ts), [scenario-07-resumable-upload.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-07-resumable-upload.test.ts), [scenario-08-unreadable-review.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-08-unreadable-review.test.ts), [scenario-16-corrupt-images.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-16-corrupt-images.test.ts)

---

## 2. How to Test Phase 5 Manually

1. Restart **`pnpm dev`** (starts `evaluation-service :4003`, `scanning-worker`, and `scanning-hub :4102` alongside existing services).
2. Open **http://localhost:5173** → switch Dev Role to **`EXAM_ADMIN`** (or `SCANNING_OPERATOR`) → click **Scanning & Attendance**.
3. Click **Simulate Mixed Fault Batch** → wait ~1–2s and click **Refresh**:
   - Observe **Ingested Valid Sheets = `1`**, **Corrupt Isolated = `1`**, **Unreadable Review = `1`**.
   - Batch status reads **`COMPLETED_WITH_REVIEW`** (the valid sheet finished cleanly without being blocked by corrupt/unreadable files!).
4. Under **Manual Review Queue**, click **Accept (Manual Keying)** on an `OPEN` review item → observe it transition to `RESOLVED_ACCEPTED` and emit `sheet.ingested`.
5. Click **Run 3-Way Reconciliation Cutoff** to see `DISCREPANCY_REVIEW` vs `RECONCILED_FINAL` mismatch reasons live!

---

## 3. Interview Defense Q&As

- **Q: Why validate uploaded images using magic bytes instead of trusting `Content-Type`?**
  Clients can rename a corrupt/zero-byte/malicious payload to `.png` with `image/png`. Checking magic bytes (`89 50 4E 47...`, `FF D8 FF`, `%PDF-`) inside the worker isolates bad bytes before downstream OMR/scoring touches them.
- **Q: How do you guarantee re-uploading the same batch never double-scores a candidate?**
  `answer_sheets.image_sha256` has a `UNIQUE` index in PostgreSQL, and `sheet.ingested` uses `idempotencyKey = sheet-ingested:<imageSha256>` in `outbox_events`. Replays return `DUPLICATE_IGNORED` cleanly.
