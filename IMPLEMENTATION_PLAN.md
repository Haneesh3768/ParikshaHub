# ParikshaHub implementation plan

## Working rules
- Build one phase at a time; each phase ends with a verified, reviewable Git commit.
- Every feature includes a working path, an automated test, and a demonstrable failure-recovery scenario.
- Claim a scenario passes only after the runner proves it.
- Keep API processes few, ownership explicit, and services connected through versioned events; no cross-service database reads.
- Never commit real candidate data, credentials, or generated personal documents.

## Phase 1 — Runnable foundation
**Goal:** Fresh-clone startup with PostgreSQL, RabbitMQ, Redis, SeaweedFS S3 storage, and three TypeScript/Express API processes.
**Acceptance:** Docker Compose starts the stack; all three health routes return healthy; README documents startup and shutdown.
**Commit:** phase 1: establish runnable platform foundation
**Status:** Complete; one-command Compose startup succeeds, all three APIs are healthy, and payment database migrations apply at startup.

## Phase 2 — Payment correctness (scenario 1)
Payment intent per application, unique gateway transaction reference, idempotent callbacks, payment state machine, status-query reconciliation, transactional outbox, gateway simulator.
Acceptance: timeout followed by concurrent duplicate callbacks with a one-hour-old event timestamp results in one paid application and one payment event; signed callbacks, status-query disagreement audit, and repeatable scenario tests pass.
**Status:** Complete; payment and signature unit tests pass, and the seeded integration scenario passes twice.

## Phase 3 — Deterministic allocation (scenario 2)
Frozen input snapshot, preference/time/application-ID ordering, capacity and accessibility constraints, recorded run/version.
Acceptance: capacity and accessibility invariants hold; rerunning the same snapshot produces identical assignments.

**Status:** Complete; five allocator tests pass, and the seeded API scenario passes repeatedly, including same-snapshot reuse and inaccessible-seat rejection.

## Phase 4 — Admit cards (scenario 4)
Background generation, durable/retryable jobs, status read model, card versions, QR validity check, object storage.
Acceptance: kill a worker during bulk generation and restart; all eligible candidates have exactly one active card, with no gaps or duplicates.

**Status:** Complete; two durable workers generate versioned PDFs in S3-compatible storage. The worker interruption/restart scenario passes with one active card per assigned candidate, idempotent enqueue, and valid QR checks.

## Phase 5 — Scan ingestion (scenario 7)
Batch/chunk manifests, checksums, resumable upload, duplicate detection, immutable sheet objects, corrupt-image quarantine.
Acceptance: interrupted upload resumes and duplicate batch changes state no more than once.

**Status:** Complete; the seeded scan scenario passes with resumable chunks, checksum and duplicate checks, one-time manifest completion, and corrupt-image quarantine.

## Phase 6 — Versioned scoring and answer-key revisions (scenario 10)
Versioned keys and normalisation; score provenance; replayable re-scoring; audit reasons; manual review queue.
Acceptance: revised answers and a dropped question produce a new reproducible score revision with traceable inputs.

**Status:** Complete; scoring tests pass and the seeded scenario verifies the corrected key, dropped question, two score revisions, provenance replay, and manual-review routing.

## Phase 7 — Strong-level reliability
Strong-level scope covers scenarios 3, 5, 9, 11, 12, and 13, randomized invariant checks, and a published-result read model. Scenario 16 is partially covered by the scan quarantine queue.
Acceptance: each claimed scenario has a seeded runner command and invariant check.

**Status:** Partial. Scenarios 3 and 5 pass small seeded local runners: center cancellation creates a replacement allocation while preserving unaffected assignments, invalidates affected QR cards, queues one relocation notice per moved candidate, and prioritizes replacement cards; photo updates reissue only the changed candidate's card. Scenario 9 passes the stated 12,000-objection volume; upheld objections create one refund ledger row and outbox event. Gateway capture/refund success is simulated in-process, not connected to an external provider. Scenarios 11 and 12 pass an 80-submission local recovery/publication run: a killed worker's leased job is retried, unique score revisions are preserved, publication is hidden until its announced time, and read-model lookups work with scoring workers stopped. A separate bounded test measured 5,000 result lookups at 876/s, p95 175 ms, and zero failures on one local container; this does not prove sustained 2-million/hour capacity. Scenario 13 passes a 240-candidate seeded runner: workers share a database-enforced SMS cap of 100/s, simulated missing receipts trigger WhatsApp fallback, and every candidate gets one delivery without duplicate channel jobs. This small run does not meet the 900,000-in-30-minutes volume. The seeded randomized invariant runner passes 12 allocation snapshots and 29 verified scan chunks bound to 29 score revisions, including retries, conflicting uploads, manifest replay, accessibility, and source-object checksum provenance. Scenario 8 now has an idempotent operator review decision and audit history; scenario 16 creates a durable quarantine alert and proves corrupt-sheet scoring remains blocked while a valid batch completes. These operator routes are local and unauthenticated, and no external alert delivery is connected. Sustained production-volume and multi-instance load tests remain outstanding.

**Status:** Documentation, a React/Vite operator UI, signed demo sessions for candidate/board-admin/operations/department roles, role checks on proxied API requests, loopback-bound service ports, and a bounded result-read smoke test are complete. Public deployment, a three-minute walkthrough, account-level candidate/department data scoping, and sustained production-scale load tests remain outstanding.

## Phase 8 — Submission
Complete README, solution, operations, OpenAPI and event-catalogue docs; deploy if stable; record a walkthrough under three minutes.
Acceptance: clean-clone run, documented demo accounts, truthful scenario matrix, accessible public links, no secrets or real personal data.
