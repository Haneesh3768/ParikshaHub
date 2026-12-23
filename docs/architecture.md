# Architecture Overview — ParikshaHub

## 1. Service Boundaries & Deployment Topology

ParikshaHub enforces **8 isolated domain schemas (`svc_<domain>` roles) and RabbitMQ event boundaries**, organized cleanly into `frontend/` and `backend/`:

- **Core Edge & Orchestration (`backend/services/`):**
  - `api-gateway` (`:4000`) — RS256 JWT issuance/verification, 8-role RBAC, candidate BOLA isolation, Redis rate limiting, reverse proxy.
  - `candidate-exam-service` (`:4001`) — `application`, `examination`, and `admit_card` domain modules.
  - `payment-service` (`:4002`) — `payment` ledger, idempotent webhooks, reconciliation, and `objection.upheld` refund consumer.
  - `evaluation-service` (`:4003`) — `scanning` (resumable uploads, reconciliation cutoff) and `scoring` (versioned keys, objections).
  - `result-service` (`:4004`) — Independent CQRS result service (z-score shift normalisation, merit ranking, Redis cache-aside, survives evaluation outages).
  - `notification-service` (`:4005`) — Delivery state machine, DLR polling & WhatsApp fallback, isolated 40-department webhook retries.
- **Asynchronous Workers (`backend/workers/`):** `allocation-worker`, `admit-card-worker`, `scanning-worker`, `scoring-worker`.
- **Failure Simulators (`backend/simulators/`):** `payment-gateway` (`:4101`), `scanning-hub` (`:4102`), `notification-sim` (`:4103`).
- **Shared Backend Libraries (`backend/packages/`):** `contracts`, `database`, `event-utils`, `observability`, `shared-config`, `allocation-domain`, `object-storage`.
- **Target Extraction Path:** The `application`, `examination`, `admit_card`, `scanning`, and `scoring` modules own separate schemas and SQL migrations, so each can be extracted into its own standalone HTTP process whenever scaling demands it.

## 2. Authoritative Persistence vs. Caching

- **PostgreSQL** is strictly authoritative for all financial, allocation, QR validity, attendance, scoring, and result publication state.
- **Redis** stores only ephemeral rate-limit buckets, short coordination locks, and explicitly versioned/invalidated cache-aside read entries. Cache misses or Redis outages degrade cleanly to PostgreSQL without risking stale revoked QR acceptance or premature result visibility.

## 3. Core Architectural Invariants

- Transactional Outbox + Idempotent Consumer (`processed_events`) schema tables exist across all 8 schemas (`OutboxRelay` runs across `application`, `examination`, `admit_card`, `payment`, `scanning`, `scoring`, `result`, and `notification`).
- Injectable `Clock` interface across all time-sensitive flows.
- Asynchronous worker checkpointing (`lastProcessedCursor`) for crash recovery.
- Correlation ID (`x-correlation-id`) and Trace ID (`x-trace-id`) propagated end-to-end across HTTP, Pino logs, PostgreSQL outbox rows, and RabbitMQ headers.
