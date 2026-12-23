# ADR-001: Authoritative Scoring Arithmetic (+1 / -0.25 / 0 / +1 Dropped)

- **Status:** Accepted
- **Decision:** Every shift contains 150 questions scored with `+1` (correct), `-0.25` (incorrect), `0` (blank), and `+1` awarded to **all** candidates for any dropped question. Calculations run in exact integer quarter-points (`correct=4`, `incorrect=-1`, `blank=0`, `dropped=4`) inside `@pariksha/contracts` (`calculateRawScore`) and store fixed-point `Decimal(6,2)` in PostgreSQL.
- **Consequence:** Eliminates floating-point drift (e.g., 150 wrong answers always equal `-37.50`) and preserves full versioned traceability.
