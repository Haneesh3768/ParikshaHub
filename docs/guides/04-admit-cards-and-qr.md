# Admit Cards & QR — Operations Guide

Welcome to your **Phase 4 Handover Guide** covering Admit Card PDF/QR Generation (`backend/workers/admit-card-worker`), MinIO `pariksha-cards` storage, Priority Queues (`admit-card.urgent.q` vs `admit-card.bulk.q`), Crash Recovery, PostgreSQL-Authoritative QR Verification, and **Scenarios 3 (invalidation link), 4, 5, and 6**.

---

## 1. Exact Change Manifest

### Prisma Schema & Migration (`svc_admit_card`)

- [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/prisma/admit-card/schema.prisma) + [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/prisma/admit-card/migrations/202612220001_init_admit_card/migration.sql)
  - `card_candidate_projections`, `admit_card_jobs`, `admit_card_job_items`
  - `admit_cards` with partial unique index **`uq_one_valid_card_per_app`** (`WHERE status = 'VALID'`)
  - `outbox_events`, `processed_events`, append-only `audit_logs` trigger (`prevent_audit_mutation()`)

### Shared Contracts, Config & Event Utils

- [admit-card.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/admit-card.ts) — `signAdmitCardQrToken`, `verifyAdmitCardQrToken` (HMAC-SHA256 + `timingSafeEqual`), `formatAdmitCardNumber`
- [events.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/events.ts) — `ADMIT_CARD_JOB_REQUESTED`, `ADMIT_CARD_GENERATED`, `ADMIT_CARD_INVALIDATED`
- [outbox-relay.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/event-utils/src/outbox-relay.ts) — Priority & custom `routingKey` publishing support
- [env.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/shared-config/src/env.ts) — `DATABASE_URL_ADMIT_CARD`, `MINIO_BUCKET_CARDS`, `ADMIT_CARD_QR_SECRET`, `loadAdmitCardWorkerEnv`

### Worker & Services

- `@pariksha/admit-card-worker`: [pdf-generator.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/admit-card-worker/src/pdf-generator.ts) (`pdfkit` + `qrcode`), [storage.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/admit-card-worker/src/storage.ts), [worker.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/admit-card-worker/src/worker.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/admit-card-worker/src/index.ts)
- `candidate-exam-service`: [service.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/admit-card/service.ts), [router.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/modules/admit-card/router.ts), [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/app.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/candidate-exam-service/src/index.ts)
- `api-gateway`: [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts) & [proxy.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/proxy.ts) (binary-safe PDF proxying)

### Frontend UI (`frontend`)

- [AdmitCardAdminTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/admit-card/AdmitCardOpsPanel.tsx) — **Admit Cards & QR Ops** dashboard + Live QR Verifier
- [CandidatePortal.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/candidate/CandidatePortal.tsx) — Section **`6. Admit Card PDF & Signed QR Token (Phase 4)`** (download PDF, copy QR token, inspect version history)
- [ExamAdminTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/examination/ExamAdminPanel.tsx) — Shows `error_message` column and disables allocation button when total active seats = `0`
- [App.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/app/App.tsx) — Added **Admit Cards & QR Ops** tab

---

## 2. How to Test Phase 4 Manually

1. **Restart `pnpm dev`** (so `admit-card-worker` starts and `candidate-exam-service` syncs your already-allocated candidates into `admit_card.card_candidate_projections`):
   ```powershell
   pnpm dev
   ```
2. **Generate Admit Cards (`EXAM_ADMIN`):**
   - Open **http://localhost:5173** → switch Dev Role to **`EXAM_ADMIN`** → open **Admit Cards & QR Ops**.
   - Click **Generate Pending Admit Cards** → click **Refresh** after ~1–2s.
   - Confirm **`Valid Cards`** matches your allocated candidates and the job status reads **`COMPLETED`**.
3. **Download PDF & Copy Signed QR Token (`CANDIDATE`):**
   - Switch to **Candidate Portal**, log in as `haneesh.palagulla@gmail.com`, and scroll to **`6. Admit Card PDF & Signed QR Token (Phase 4)`**.
   - Click **Download PDF** — open the downloaded `.pdf` to inspect the formatted A4 admit card with embedded candidate photo and QR code!
   - Click **Copy QR Token**.
4. **Verify QR (`EXAM_ADMIN` / `SCANNING_OPERATOR`):**
   - Open **Admit Cards & QR Ops**, paste the copied token into **Verify QR**, and click **Verify QR**.
   - Confirm **`VALID ADMIT CARD`**, `Source: POSTGRESQL`, `Card Version: v1`.
   - Try modifying a single character in the token and click **Verify QR** → observe **`INVALID_QR_SIGNATURE`**!
5. **Test Scenario 5 Live (Photo Update -> Urgent `v2` Replacement):**
   - As `haneesh.palagulla@gmail.com` in **Candidate Portal**, upload a new photo in section `2`.
   - Switch back to **Admit Cards & QR Ops** and refresh:
     - Observe a new **`URGENT_PHOTO` (`URGENT (10)`)** job processed ONLY for your candidate!
     - Paste your **old `v1` QR token** into **Verify QR** → confirm **`REJECTED — INVALID (PHOTO_UPDATED)`**!
     - Copy the **new `v2` QR token** from Candidate Portal → verify it returns **`VALID ADMIT CARD` (`v2`, `Photo Version: v2`)**!
6. **Test Scenario 3 Invalidation Link:**
   - Cancel a centre in **Exam Admin & Allocation** → check **Admit Cards & QR Ops** → affected cards flip immediately to `INVALID` or `SUSPENDED_CAPACITY_SHORTFALL`.

---

## 3. Interview Defense Q&As

- **Q: Why use a separate `admit-card.urgent.q` (`x-max-priority: 10`) instead of one queue?**
  During a 900,000-card bulk generation spike, a single FIFO queue would trap urgent photo-change regenerations behind hundreds of thousands of pending bulk jobs. Separate routing keys and a priority queue let single-card updates leapfrog the backlog immediately.
- **Q: Why verify QR status from PostgreSQL instead of trusting Redis directly?**
  A revoked or replaced admit card must never grant entry to an examination hall just because a cache invalidation message was delayed or lost. Redis holds non-authoritative metadata while PostgreSQL's unique index (`uq_one_valid_card_per_app`) remains the single source of truth.
- **Q: How does `admit-card-worker` survive crashing halfway through generating cards?**
  Each card writes its PDF to MinIO, then commits card insertion + old-card invalidation + `admit_card_job_items.status = 'DONE'` + `last_processed_index` in one local ACID transaction. On restart, existing `(application_id, target_version)` cards are skipped idempotently and remaining `PENDING` items resume immediately.
