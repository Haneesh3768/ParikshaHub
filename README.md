# ParikshaHub

Take-home assessment project for a fictional state recruitment examination platform.

See IMPLEMENTATION_PLAN.md for phase status and acceptance criteria.

## Start

Requirements: Docker with Docker Compose.

    docker compose up --build -d

Open the React/Vite demo at http://localhost:5173/. It asks you to sign in with one of the role accounts below. API, database, broker, Redis, and object-store host ports are bound to localhost so remote browsers must go through the authenticated UI proxy.

The UI runs as its own Vite service and proxies API requests through the Compose network. Local API health routes remain available on localhost ports 3001, 3002, and 3003 for scenario runners. PostgreSQL is on localhost:5433 and RabbitMQ management is at http://localhost:15672 (local credentials: pariksha / local-only-change-me); the S3-compatible endpoint is at http://localhost:8333.

### Demo role accounts

| Role | Username | Local demo password | Dashboard access |
|---|---|---|---|
| Candidate | `candidate` | `demo-candidate` | Payment and result lookup |
| Board Admin | `board-admin` | `demo-board` | Allocation, scoring, publication, and demo scenarios |
| Operations | `operations` | `demo-operations` | Service/job overview, scan review, and delivery status |
| Department | `department` | `demo-department` | Published result lookup |

The Vite server issues an eight-hour, signed, HttpOnly SameSite session cookie and enforces role access on proxied API routes. These are shared demo accounts over synthetic records, not production identity management; candidate and department record-level ownership is not implemented. Before putting the demo on a public host, replace `DEMO_AUTH_SECRET` and all four passwords, set `DEMO_AUTH_COOKIE_SECURE=true` behind HTTPS, and provide the resulting credentials to reviewers. Copy `.env.example` to `.env` to override the local Compose defaults.

Stop containers and keep local data:

    docker compose down

Remove local demo data volumes:

    docker compose down -v

These credentials are for local development only. Replace them before any public deployment.
## Payment duplicate-callback scenario

Run against the local Compose stack:

    pnpm scenario:payment-duplicate -- --seed demo-1

The seed makes the scenario repeatable. It simulates a gateway timeout, then delivers a callback with a one-hour-old event timestamp twice. The runner checks one intent, one processed callback, a paid result, and one payment-paid outbox event, and an audited status-query disagreement.

## Deterministic allocation scenario

Run after the local stack is up:

    pnpm scenario:allocation

The seeded scenario posts an allocation snapshot twice in different applicant order, verifies both requests return the same run and hash, checks the persisted current assignments, and confirms an inaccessible seat request is rejected with HTTP 409. Allocation uses preference rank first, then accessibility needs, application time, and candidate ID, while respecting disjoint general, ground-floor, scribe, and dual-access seat pools.

## Admit-card worker recovery scenario

Run after an allocation run exists and the local Compose stack is up:

    pnpm scenario:admit-cards

The scenario enqueues one durable job per allocated candidate, waits for worker 1 to claim a job, forcibly stops it while generation is delayed, restarts it, and waits for the expired lease to be recovered. It checks that every candidate has one active versioned PDF card, duplicate enqueue creates no additional jobs, and the card QR token verifies. The two workers can be started with the rest of the stack using `docker compose up --build -d`.

## Strong admit-card scenarios

Center cancellation creates a new allocation run, moves only candidates from the cancelled center, keeps the other candidates' center/shift/seat assignments, invalidates the affected old QR cards, queues one deduplicated relocation notice, and prioritizes replacement cards:

    pnpm scenario:center-cancellation

Photo update uploads a validated image to object storage and reissues only that candidate's card with the new photo version:

    pnpm scenario:admit-card-photo-reissue

## Objection refund scenario

The runner creates and pays for 12,000 answer-key objections at ₹100 each, applies seeded upheld/rejected decisions, repeats capture and refund requests, and checks refund count and total against the paid amount:

    pnpm scenario:objection-refunds

The objection payment capture and refund success are local simulator behavior recorded with ledger and outbox transactions; they do not call an external financial provider.

## Scoring recovery and result publication

This runner kills a scoring worker with an active lease, restarts the standby worker, checks every submission has one revision, schedules a publication in the future, then stops both scoring workers and reads the published result model:

    pnpm scenario:scoring-recovery-results

The run uses a small local fixture. It proves retry and publication gating, not the assessment's 300,000-sheet recovery or 2,000,000-lookup capacity targets.

## Result notification fallback

This runner publishes a 240-candidate result, lets two workers share the 100-per-second SMS cap, checks the deterministic 2% vendor-drop simulation, and verifies each missing SMS receipt gets one WhatsApp fallback without duplicate channel jobs:

    pnpm scenario:notification-fallback

The assessment's 900,000 notifications in 30 minutes equals 500 sends per second, above the stated SMS provider's 100-per-second limit. The prototype back-pressures safely and does not claim that larger target is met.

## Result read-model capacity smoke test

Run a bounded local lookup test that creates its own 80-candidate result fixture, publishes it, and measures concurrent candidate-result reads:

    pnpm scenario:result-read-load

Set `LOOKUP_REQUESTS`, `LOOKUP_CONCURRENCY`, and `LOAD_SEED_CANDIDATES` to change the fixture and request load. The verified default run completed 5,000 lookups with zero failures at 876 lookups/second and 175 ms p95 on this local stack. This is a single-container smoke result, not a production or 2-million-lookup capacity guarantee.

## Resumable scan-ingestion scenario

Run after the Compose stack is up and an allocation run exists:

    pnpm scenario:scan-ingestion

The runner creates a three-chunk batch, uploads one chunk, inspects its durable partial state, and resumes the remaining chunks. It checks idempotent batch creation, same-checksum replay, conflicting duplicate rejection, one-time manifest completion, and quarantine of corrupt image data. It also verifies a durable operator alert, an idempotent rescan decision with audit history, rejection of scoring for the quarantined sheet, and successful scoring of an independent valid sheet. Chunk bodies are SHA-256 checked and saved to the S3-compatible object store.

## Randomized strong-level invariants

Run the seeded randomized suite after the Compose stack is up:

    pnpm scenario:randomized-invariants

The default seed is `20261206`; set `SCENARIO_SEED` to explore another reproducible input sequence. The runner checks 12 allocation snapshots and randomized scan batches, including capacity/accessibility and preference invariants, chunk retry/conflict handling, manifest replay, immutable scan-object provenance on score revisions, and score idempotency. The latest verified run covered 29 scan chunks and score revisions. Each execution uses a unique data namespace so it can be rerun without cleanup. These local randomized fixtures do not prove production-scale throughput.

## Versioned scoring scenario

Run after the Compose stack is up:

    pnpm scenario:scoring-revisions

The scenario publishes an initial key, records a candidate submission, scores it, publishes a corrected key that also drops one question, and recalculates. It verifies score provenance, deterministic replay for both key versions, revision history, and manual-review creation for an unknown question.

## Checks and worker scaling

Run all TypeScript checks with `pnpm check`; run candidate payment tests with `pnpm --filter @parikshahub/candidate-api test` and examination domain tests with `pnpm --filter @parikshahub/examination-api test`.

Scale the scan-validation consumer with `docker compose up --scale scan-validation-worker=3 -d`. Scale the second admit-card worker service with `docker compose up --scale admit-card-worker-2=3 -d`.

## Documentation

- [Solution, requirements, architecture, scenario status, and limitations](docs/solution.md)
- [OpenAPI specification](docs/openapi.yaml)
- [Event and queue catalog](docs/events.md)
- [Operations and capacity notes](docs/operations.md)
- [Implementation plan and phase status](IMPLEMENTATION_PLAN.md)

The repository is not currently deployed publicly. The local demo has role sign-in at the UI proxy, but it is not production identity management and uses synthetic records only. A walkthrough video is still outstanding.
