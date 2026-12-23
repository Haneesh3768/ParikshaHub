# Solution & Requirements Specification — ParikshaHub

## 1. Scale & Operational Targets

- **Candidates:** 900,000
- **Examination Network:** 450 centres across 30 districts
- **Schedule:** 3 shifts across 2 days (~300,000 candidates/shift)
- **Paper Structure:** 150 questions per shift
- **Marking Scheme (Non-Negotiable):**
  - Correct Answer: **+1.00**
  - Incorrect Answer: **-0.25**
  - Unattempted / Blank: **0.00**
  - Dropped Question: **+1.00 awarded to every candidate** regardless of attempted/wrong/blank status
- **Read Peak:** ~2,000,000 result lookups in the first hour after publication
- **Downstream:** 900,000 notifications + 40 recruiting departments

## 2. Explicit Assumptions & Engineering Justifications

1. **3 Ranked District Preferences + Structured Accessibility Flags:** Captures deterministic preference priority (`Pref 1 -> 2 -> 3 -> nearest district`) while placing `GROUND_FLOOR` / `SCRIBE_EXTRA_TIME` candidates first into verified accessible seats.
2. **Incremental Cohort Reallocation on Centre Cancellation:** Cancelling one centre checks compatible remaining capacity first. If insufficient, raises `CAPACITY_SHORTFALL_EXCEPTION` and suspends affected cards rather than overbooking or reshuffling unaffected candidates.
3. **Attendance Reconciliation Cutoff Gate:** Result publication requires every shift to enter `RECONCILED_FINAL` after an injectable cutoff timestamp; post-publication attendance corrections trigger a formal `ResultRevision`.
4. **Notification Capacity Gap Mitigation:** A single `100 msg/s` SMS vendor requires **150 minutes** for 900,000 messages (`5x` deficit vs. a 30-minute SLA). Production scaling uses either a 5-provider SMS pool (`500 msg/s`) or parallel SMS + WhatsApp primary splitting, while Scenario 13 explicitly exercises the `100 msg/s` + 2% silent drop profile using DLR timeout reconciliation into WhatsApp fallback (zero duplicate SMS sends).
5. **Scale Profiles:** Identical algorithms and transactional constraints execute across `SMOKE` (1,000), `MEDIUM` (50,000), and `FULL` (900,000) profiles.
