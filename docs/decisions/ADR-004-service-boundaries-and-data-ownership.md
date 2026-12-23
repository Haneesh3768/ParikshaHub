# ADR-004: Modular Service Boundaries, PostgreSQL Authority & Strict Schema Ownership

- **Status:** Accepted
- **Decision:**
  1. Isolate all 8 bounded PostgreSQL schemas (`svc_<domain>` least-privilege roles) and RabbitMQ contracts while deploying grouped services (`api-gateway`, `candidate-exam-service`, `payment-service`, `evaluation-service`, independent `result-service`, independent `notification-service`) and dedicated workers (`allocation-worker`, `admit-card-worker`, `scanning-worker`, `scoring-worker`). Extract remaining modules into standalone processes whenever scaling requires it.
  2. PostgreSQL is strictly authoritative for result publication (`scheduledPublishAt`) and admit-card validity (`cardVersion`, `status`). Redis acts strictly as an ephemeral, explicitly invalidated cache-aside & rate-lock layer.
  3. Outbox (`outbox_events`), consumer deduplication (`processed_events`), and append-only `audit_logs` live inside every bounded schema and commit atomically with domain state.
