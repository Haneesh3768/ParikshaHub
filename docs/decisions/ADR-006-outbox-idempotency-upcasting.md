# ADR-006: Transactional Outbox, Idempotent Consumer & Event Upcasting

- **Status:** Accepted
- **Decision:** Every state-changing event is inserted into `<schema>.outbox_events` inside the same ACID database transaction as the domain write and claimed via `SELECT ... FOR UPDATE SKIP LOCKED`. Consumers verify `eventId` uniqueness in `<schema>.processed_events` inside their local transaction, route failures through exponential TTL retry queues into `.dlq`, and apply `EventUpcasterRegistry` transformations when concurrent schema versions (`v1`/`v2`) coexist.
