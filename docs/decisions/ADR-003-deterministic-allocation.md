# ADR-003: Deterministic Allocation, Snapshot Freezing & Centre Cancellation

- **Status:** Accepted
- **Decision:** Allocations read an immutable `allocation_snapshots` input ordered deterministically by `(submittedAt ASC, applicationNumber ASC, applicationId ASC)`, allocate accessibility-constrained candidates first, run in 5k-row checkpoints, and end with a mandatory validation stage. Cancelling a centre runs a pre-commit compatibility feasibility check and halts with `CAPACITY_SHORTFALL_EXCEPTION` if remaining capacity cannot absorb the cohort.
