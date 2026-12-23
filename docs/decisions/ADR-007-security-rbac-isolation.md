# ADR-007: Production Security, RBAC, BOLA Isolation & Audit Immutability

- **Status:** Accepted
- **Decision:** API Gateway enforces `RS256` JWT validation, 8-role RBAC guards (`requireRoles`), and strict candidate BOLA isolation (`requireCandidateIsolation`). Development token issuance (`ENABLE_DEV_AUTH`) is programmatically prohibited when `NODE_ENV=production`. Security and admin mutations write to append-only `<schema>.audit_logs` tables guarded by PostgreSQL triggers blocking `UPDATE` and `DELETE`.
