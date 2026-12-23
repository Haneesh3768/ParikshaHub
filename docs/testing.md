# Testing Strategy & Verification Policy — ParikshaHub

## 1. Evidence Rule

No feature, module, or distributed invariant is marked `VERIFIED` based on design intent alone. Verification reports record executed test output and failure-injection observations under `docs/verification/`.

## 2. Test Projects (`vitest.config.ts`)

- **`pnpm test:unit`:** Fast deterministic domain tests (including `fast-check` property-based allocator tests) using injectable `Clock` and mocked dependencies (`tests/unit/`).
- **`pnpm test:integration`:** Live tests exercising PostgreSQL schema/role isolation, append-only `audit_logs`, Transactional Outbox + RabbitMQ + `IdempotentConsumer` deduplication, MinIO S3 read/write, authoritative QR validation, 3-way attendance reconciliation, and `api-gateway` `/readyz` (`tests/integration/`).
- **`pnpm test:scenarios`:** Executable runners for all 18 failure and scale scenarios (`tests/scenarios/scenario-01..18-*.test.ts`).
- **Load Test (`tests/load/result-lookups.k6.js`):** k6 script targeting `556 req/s` (`2,000,000` lookups/hour) with `p95 < 250ms` and `p99 < 600ms` thresholds.
