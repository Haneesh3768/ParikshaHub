# ADR-008: Executable Verification Evidence & Scale Profile Policy

- **Status:** Accepted
- **Decision:** No architectural invariant or module is considered verified without executed test runs and reproducible evidence logged in `docs/verification/`. Local execution supports `SMOKE` (1k), `MEDIUM` (50k), and `FULL` (900k) scale profiles using identical domain algorithms, database constraints, and queue topologies, paired with injectable `Clock` for deterministic time-sensitive testing.
