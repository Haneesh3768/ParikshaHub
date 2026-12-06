# ParikshaHub: derived requirements and design

## Scope and status

This is a runnable local assessment prototype, not a production examination platform. It implements scenarios 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, and 13 with seeded runners and includes randomized allocation, scan-ingestion, and score-provenance invariants. Scenario 8 has a local operator review decision and audit trail for unreadable scans; scenario 16 has durable quarantine alerts and valid-batch isolation. Reviewer identity is not authenticated, and no OCR/OMR is implemented. Objection capture/refund and SMS/WhatsApp delivery are deterministic local simulations recorded transactionally; no external financial or messaging provider is connected. Remaining strong-level work is listed in [IMPLEMENTATION_PLAN.md](../IMPLEMENTATION_PLAN.md).

The local React/Vite UI at `http://localhost:5173/` now has four demo role accounts (candidate, board admin, operations, department). Its Vite server issues signed HttpOnly sessions and enforces role access on proxied API requests; Compose binds direct API and infrastructure ports to loopback. This is demo access control over synthetic fixtures, not production identity management: candidate and department ownership scoping, real department integration, public deployment, and the walkthrough video are still outstanding. The local result read model is seeded at 80 rows and is not a substitute for the required scaled load test. Do not use this stack for real candidate records. Demo identifiers and credentials are local-only.

## Requirements derived from the brief

- A gateway callback may be late or duplicated. Payment state must change once, with signed callbacks, a reconciliation audit, and a durable event record.
- Allocation must respect capacity and accessibility constraints, follow stated preferences, and produce the same result from an equivalent frozen input snapshot.
- Admit-card generation must survive worker termination. Jobs and active cards are durable, card objects live outside PostgreSQL, and the QR token is checked against active card state.
- Scan ingestion must resume from partial progress, detect identical and conflicting duplicates, verify a checksum manifest, and isolate unreadable images for operator review.
- Scoring applies +1 for a correct answer, -0.25 for a nonblank wrong answer, 0 for blank, accepts multiple key answers, and awards the question's mark to every candidate when it is dropped.
- A revised answer key creates a new score revision with its answer-key version, normalization version, scorer version, input hashes, and reason. Replays of the same submission/key/scorer tuple reuse the score revision.
- Services own their database state. The candidate API owns payment data; the examination API owns allocation, cards, scans, and score history. The integration API calls the candidate API for its signed gateway simulator.

## Architecture

```mermaid
flowchart LR
  SIM[Integration API<br/>gateway simulator] -->|signed HTTP callbacks| CAND[Candidate API]
  CAND --> CDB[(Candidate PostgreSQL)]
  CAND -->|transactional outbox| MQ[(RabbitMQ topic exchange)]
  EXAM[Examination API] --> EDB[(Examination PostgreSQL)]
  EXAM -->|scan outbox| MQ
  MQ -->|scan.chunk.received| SCAN[Scan validation worker]
  SCAN -->|HeadObject verification| S3[(SeaweedFS S3)]
  EXAM -->|PDF and QR storage| S3
  EDB -->|durable admit-card jobs| CARD1[Admit-card worker 1]
  EDB -->|durable admit-card jobs| CARD2[Admit-card worker 2]
  CAND --> REDIS[(Redis)]
  EXAM --> REDIS
```

Compose runs three API processes, PostgreSQL databases owned by candidate and examination services, RabbitMQ, Redis, SeaweedFS, two admit-card worker processes, and one scan-validation worker process. The candidate outbox relay publishes application and payment events. The scan-validation worker consumes a durable RabbitMQ queue. Admit-card jobs use PostgreSQL row locks and expiring leases so a worker can recover a job after a crash.

## Decisions

| Decision | Reason and trade-off |
|---|---|
| TypeScript, Express, pnpm, Drizzle | Matches the requested stack and gives checked route/domain boundaries plus SQL migrations. |
| Separate candidate and examination databases | Keeps payment ownership apart from examination state; local compose uses two PostgreSQL containers. |
| PostgreSQL transactional outbox for payment and scan events | Business state and event intent commit together. The relay waits for RabbitMQ publisher confirms and safely retries. |
| RabbitMQ durable topic exchange and explicit event versions | Supports asynchronous consumers and future event evolution. Only scan validation currently has a consuming worker. |
| PostgreSQL lease-based admit-card jobs | Job rows remain durable; `FOR UPDATE SKIP LOCKED` supports parallel workers; a 30-second lease permits recovery after process death. |
| SeaweedFS S3-compatible object storage | Keeps PDF cards and scan chunks out of relational rows while remaining local and containerized. |
| Deterministic allocation and SHA-256 input snapshots | Makes equivalent requests verifiable and safely reusable. Hard accessibility constraints are applied before flexible seat reuse. |
| Dropped answer-key questions are excluded from both score and maximum | Explicit demo policy; this policy must be confirmed with the recruiting authority before real use. |
| Unknown answer IDs become manual-review records | Avoids silently ignoring data inconsistencies. Manual-review queue operations are not yet authenticated. |

## Scenario matrix

| Assessment scenario | Status | Runner |
|---|---|---|
| 1. Late duplicate payment callback | Pass | `pnpm scenario:payment-duplicate -- --seed demo-1` |
| 2. Deterministic allocation | Pass, small seeded sample | `pnpm scenario:allocation` |
| 3. Centre cancellation and reassignment | Pass, four seeded candidates; notice rows queued exactly once | `pnpm scenario:center-cancellation` |
| 4. Admit-card worker killed/restarted | Pass, four seeded applicants | `pnpm scenario:admit-cards` |
| 5. Photo change reissue priority | Pass, two seeded candidates; only changed candidate reissued | `pnpm scenario:admit-card-photo-reissue` |
| 6. Concurrent card downloads | Not implemented | — |
| 7. Interrupted and duplicate scan upload | Pass, small seeded batch | `pnpm scenario:scan-ingestion` |
| 8. Human review for unreadable sheets | Local review decision, idempotent replay, audit history, and scoring gate; reviewer identity is not authenticated and OCR/OMR is not implemented | `pnpm scenario:scan-ingestion` |
| 9. Objection payments/refunds | Pass at 12,000 objections; 4,000 upheld seeded outcomes created exactly 4,000 refunds | `pnpm scenario:objection-refunds` |
| 10. Corrected answer key and dropped question | Pass, small seeded sample | `pnpm scenario:scoring-revisions` |
| 11. Scoring worker crash during bulk re-score | Pass, 80 seeded submissions; one lease recovered and one revision per submission | `pnpm scenario:scoring-recovery-results` |
| 12. Timed result publication and read-model load | Pass, 80 seeded rows; results hidden until announced time and available with scoring workers stopped. A separate local smoke run measured 5,000 lookups at 876/s, p95 175 ms, zero failures; sustained assessment-scale load is unproven. | `pnpm scenario:scoring-recovery-results`, `pnpm scenario:result-read-load` |
| 13. SMS/WhatsApp delivery fallback | Pass, 240 seeded candidates; missing SMS receipts fell back once and every candidate received a message. Target volume remains unproven. | `pnpm scenario:notification-fallback` |
| Randomized allocation/scan/scoring invariants | Pass, fixed seed; 12 allocation snapshots and 29 verified chunks linked to 29 idempotent score revisions with source checksums/object keys. Small local run only. | `pnpm scenario:randomized-invariants` |
| 16. Corrupt image quarantine | Pass locally: durable operator alert, acknowledged review audit, corrupt sheet remains quarantined, and valid batch scores independently; no external alert delivery | `pnpm scenario:scan-ingestion` |

The acceptance runners use tiny fixtures. The 5,000-request read smoke is a single local run, not a sustained or multi-instance benchmark. They do not prove behavior at 900,000 to 2,000,000 records.

## Conflicts, open questions, and limitations

- The brief gives large-scale volumes but not retention, privacy, exam calendars, centre selection, or exact scoring policy. These must be confirmed before production.
- The notification target of 900,000 sends in 30 minutes requires 500 sends/second, while the stated SMS vendor accepts 100/second (180,000 in that window). Meeting both requires another provider or substantial WhatsApp capacity; the local worker applies back-pressure and does not claim the 30-minute target.
- Accessibility pools are modeled as non-overlapping general, ground-floor-only, scribe-only, and dual-access pools. Real centers may need more nuanced capacity constraints.
- Scan chunks in this prototype are bounded binary image payloads with header checks. It does not perform OCR/OMR or establish candidate identity from image contents.
- Bulk re-scoring uses leased database jobs and final-key publication waits until each submission has a score revision. Single-submission recalculation remains synchronous for the demonstration API.
- Several routes are unauthenticated and expose operational/candidate identifiers. This is acceptable only for local demo data.
- No deployment target, public URL, real monthly infrastructure quote, demo-role logins, or video link is available yet.

## AI use and validation

AI assistance was used to draft and implement parts of the code, tests, and documentation. The repository was checked with TypeScript, unit tests, Compose validation, database migrations, and seeded API scenarios. This does not replace a human review of every line; the author should understand and be prepared to explain the scoring rule, transaction boundaries, queue acknowledgement, lease recovery, and known limitations before the live interview.
