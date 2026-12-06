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
**Status:** Foundation committed; container startup validation pending because Docker Desktop service cannot be started in this environment.

## Phase 2 — Payment correctness (scenario 1)
Payment intent per application, unique gateway transaction reference, idempotent callbacks, payment state machine, status-query reconciliation, transactional outbox, gateway simulator.
Acceptance: timeout followed by duplicate and late success callbacks results in one paid application and one payment event; automated scenario checks it.

## Phase 3 — Deterministic allocation (scenario 2)
Frozen input snapshot, preference/time/application-ID ordering, capacity and accessibility constraints, recorded run/version.
Acceptance: capacity and accessibility invariants hold; rerunning the same snapshot produces identical assignments.

## Phase 4 — Admit cards (scenario 4)
Background generation, durable/retryable jobs, status read model, card versions, QR validity check, object storage.
Acceptance: kill a worker during bulk generation and restart; all eligible candidates have exactly one active card, with no gaps or duplicates.

## Phase 5 — Scan ingestion (scenario 7)
Batch/chunk manifests, checksums, resumable upload, duplicate detection, immutable sheet objects, corrupt-image quarantine.
Acceptance: interrupted upload resumes and duplicate batch changes state no more than once.

## Phase 6 — Versioned scoring and answer-key revisions (scenario 10)
Versioned keys and normalisation; score provenance; replayable re-scoring; audit reasons; manual review queue.
Acceptance: revised answers and a dropped question produce a new reproducible score revision with traceable inputs.

## Phase 7 — Strong-level reliability
Add scenarios 3, 5, 9, 11, 12, 13 and 16 where time permits; result read model, refunds, notification fallback, revision delivery, randomized invariants.
Acceptance: each claimed scenario has a seeded runner command and invariant check.

## Phase 8 — Submission
Complete README, solution, operations, OpenAPI and event-catalogue docs; deploy if stable; record a walkthrough under three minutes.
Acceptance: clean-clone run, documented demo accounts, truthful scenario matrix, accessible public links, no secrets or real personal data.