# Scoring & Objections — Operations Guide

Welcome to your **Phase 6 Handover Guide** covering `scoring` schema (`svc_scoring`), `backend/workers/scoring-worker`, Revised Answer Keys (`+1 / -0.25 / 0 / +1 dropped`), `12,000` Objections & Exact-Once Refund Outbox, Checkpointed Re-Scoring Recovery, Late Attendance Handling, and **Scenarios 9, 10, 11, and 15**.

---

## 1. Exact Change Manifest

- **Prisma Schema & Migration (`svc_scoring`):** [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/prisma/scoring/schema.prisma), [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/prisma/scoring/migrations/202612220001_init_scoring/migration.sql) (`uq_one_active_score_per_app`, integer `quarter_points`, append-only `audit_logs`)
- **Worker:** `backend/workers/scoring-worker` — [worker.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/scoring-worker/src/worker.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/workers/scoring-worker/src/index.ts) (`handleScoringProjectionEvent` for late/out-of-order attendance)
- **Service (`backend/services/evaluation-service`):** [service.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/modules/scoring/service.ts), [router.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/modules/scoring/router.ts), [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/app.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/evaluation-service/src/index.ts)
- **Gateway & UI:** `/api/v1/admin/scoring` proxy in [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts), [ScoringOpsTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/scoring/ScoringAnswerKeysPanel.tsx), [App.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/app/App.tsx)
- **Scenarios:** [scenario-09-12k-objections.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-09-12k-objections.test.ts), [scenario-10-revised-answer-key.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-10-revised-answer-key.test.ts), [scenario-11-rescore-crash.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-11-rescore-crash.test.ts), [scenario-15-late-attendance.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-15-late-attendance.test.ts)

---

## 2. How to Test Phase 6 Manually

1. Restart **`pnpm dev`** (starts `scoring-worker` alongside `evaluation-service`).
2. Open **http://localhost:5173** → switch Dev Role to **`EVALUATION_OFFICER`** (or `EXAM_ADMIN`) → click **Scoring & Answer Keys**.
3. _(First upload/ingest sheets in **Scanning & Attendance** — e.g. click **Simulate Mixed Fault Batch** and accept manual review items.)_
4. Back in **Scoring & Answer Keys**, click **Publish Provisional Key & Score** → **Refresh** to see `v1` scores (`SCORED` / `PENDING_ATTENDANCE`) and the Merkle hash.
5. Click **Publish Revised Key & Re-Score** (changes Q1–Q3 to `B` and drops Q4 for `+1` to all) → **Refresh** to see `v2` active scoring job complete with a new Merkle hash while `v1` remains auditable in `scoring.candidate_scores`.

---

## 3. Interview Defense Q&As

- **Q: Why store scores as integer `quarter_points` instead of floats?**
  `0.25` is exact in base-2, yet summing many decimals across normalised/adjusted pipelines introduces drift risks. Storing integer quarter-points (`+4 / -1 / 0 / +4 dropped`) alongside `NUMERIC(6,2)` guarantees exact arithmetic in both JS and PostgreSQL.
- **Q: How does re-scoring recover safely after crashing halfway through 300,000 sheets?**
  Each batch uses a monotonic `seq_index` keyset cursor, updates `is_active = FALSE` + upserts `(application_id, answer_key_version, scoring_version)` atomically alongside `last_seq_cursor`, and computes a 128-bucket SQL Merkle `output_hash` upon completion.
