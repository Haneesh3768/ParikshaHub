# ADR-005: Attendance Reconciliation Gate & Post-Publication Revision Workflow

- **Status:** Accepted
- **Decision:** Final result publication is blocked until all 3 shifts transition to `RECONCILED_FINAL` after an injectable cutoff timestamp (`attendanceCutoffAt`). Any audited attendance correction occurring post-publication triggers `attendance.corrected.post_publication`, recalculates affected scores, and produces a new immutable `ResultRevision` alongside candidate and department notifications.
