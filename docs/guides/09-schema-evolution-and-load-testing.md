# Schema Evolution & Platform Readiness Guide

Welcome to your **Phase 9 Handover Guide** — all **18 ParikshaHub distributed-system scenarios** are now implemented and verified across **7 isolated PostgreSQL schemas** (`application`, `payment`, `examination`, `admit_card`, `scanning`, `scoring`, `result`, `notification`).

---

## 1. Phase 9 Additions

- **End-to-End Objection Refund Consumer:** Wired `payment.objection-refund.q` in [backend/services/payment-service/src/index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/payment-service/src/index.ts) listening to `EVENT_TYPES.OBJECTION_UPHELD` and invoking `processor.processRefundOnce({ referenceId: objectionId })` with exact-once idempotency.
- **Scenario 17 Runner:** [scenario-17-event-schema-evolution.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-17-event-schema-evolution.test.ts) proves concurrent `v1` and `v2` consumers process mixed event versions safely via `EventUpcasterRegistry`.
- **k6 Load Test Script:** [result-lookups.k6.js](file:///d:/Projects/Pariksha-Hub/tests/load/result-lookups.k6.js) targets `556 req/s` (`2,000,000` lookups/hour) with `p95 < 250ms` & `p99 < 600ms` thresholds.

---

## 2. Running the Full 18-Scenario Suite & Load Test

1. **Stop `pnpm dev`** (so live workers don't consume messages from test runs), then run:
   ```powershell
   pnpm test:unit
   pnpm test:integration
   pnpm test:scenarios
   ```
   _(Optional full-scale env flags: `$env:SCENARIO2_DB_SCALE='FULL'` for 900k allocation DB run; `$env:SCENARIO11_SCALE='FULL'` for 300k rescore DB run.)_
2. **Run the k6 Result Lookup Benchmark** (with `pnpm dev` running and `k6` installed):
   ```powershell
   k6 run -e BASE_URL=http://localhost:4000 -e TOKEN=<candidate_jwt> -e CANDIDATE_ID=<uuid> tests/load/result-lookups.k6.js
   ```
3. **One-Command Local Startup:**
   ```powershell
   docker compose up -d
   pnpm db:migrate
   pnpm build
   pnpm dev
   ```
   Open **http://localhost:5173** to explore all 8 role-aware dashboards: Candidate Portal, Exam Admin & Allocation, Admit Cards & QR Ops, Scanning & Attendance, Scoring & Answer Keys, Results & Merit Ops, Notifications & Depts, Finance & Simulator Ops, and Infra & RBAC Workbench.
