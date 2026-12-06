# Events and queues

All messages use JSON and carry an event ID, event type, schema version, and occurrence timestamp. RabbitMQ uses the durable topic exchange `parikshahub.events.v1`. Producers persist event intent in the service-owned PostgreSQL outbox before publishing, wait for publisher confirms, then mark the outbox row published. A crash between publish and marking may deliver a duplicate; consumers must be idempotent.

## Catalog

| Event | Version | Producer | Consumer/queue | Payload | Retry and failure behavior |
|---|---:|---|---|---|---|
| `application.submitted` | 1 | Candidate API outbox | No consumer currently | `{ applicationId, candidateId }` | Persistent publish-confirm relay retries unpublished rows. |
| `payment.intent.created` | 1 | Candidate API outbox | No consumer currently | `{ paymentIntentId, applicationId, amountPaisa }` | Same outbox behavior. |
| `payment.paid` | 1 | Candidate API outbox | No consumer currently | `{ paymentIntentId, applicationId, amountPaisa, gatewayTransactionReference }` | Same outbox behavior; event dedupe key is unique per intent/type. |
| `payment.failed` | 1 | Candidate API outbox | No consumer currently | Same payment identity and amount fields | Same outbox behavior. |
| `answer_key.objection.paid` | 1 | Candidate API objection payment transaction | No consumer currently | `{ objectionId, applicationId, questionId, amountPaisa }` | Outbox is inserted in the same transaction as the paid objection. Local gateway capture is simulated. |
| `answer_key.objection.refunded` | 1 | Candidate API upheld-objection decision transaction | No consumer currently | `{ objectionId, paymentId, applicationId, amountPaisa, refundId }` | Unique objection/refund idempotency keys prevent duplicate ledger rows; the local simulator marks gateway refund success in the transaction. |
| `scan.chunk.received` | 1 | Examination API scan outbox | `scan.validation.v1`, consumed by `scan-validation-worker` | `{ batchId, chunkIndex, checksum, objectKey }` | Persistent queue; the worker checks S3 object existence and matches its stored checksum reference, writes its event ID to `processed_scan_events`, marks the chunk verified, then ACKs. Invalid/failed messages are rejected to `parikshahub.dead-letter.v1` / `scan.validation.dlq.v1`. No automatic retry policy is configured for the DLQ. |

## Envelope

```json
{
  "id": "event UUID",
  "type": "scan.chunk.received",
  "schemaVersion": 1,
  "occurredAt": "2026-12-06T00:00:00.000Z",
  "data": {
    "batchId": "batch UUID",
    "chunkIndex": 0,
    "checksum": "sha256 hex",
    "objectKey": "scan-batches/batch-id/chunk-0-hash"
  }
}
```

AMQP message properties include persistent delivery, `messageId`, `type`, JSON content type, and a `schemaVersion` header. Consumers reject unsupported types/versions to the dead-letter queue rather than interpreting a newer payload as the old shape.

## Non-broker work

Admit-card generation uses durable `admit_card_jobs` rows claimed with `FOR UPDATE SKIP LOCKED` and a 30-second lease. Scoring recalculations use `score_jobs` rows, a 15-second lease, retryable workers, and a unique submission/key-version constraint. Result publication builds `result_read_model` rows and one SMS `notification_jobs` row per candidate in a transaction after every submission has a score for the current key. Read endpoints gate access on the announced timestamp and use only the materialized model, so they continue to work while scoring workers are stopped. Notification workers share a PostgreSQL rate counter (100 SMS/s), simulate delayed delivery receipts, and enqueue a deduplicated WhatsApp job when an SMS receipt is absent. These use database-backed queues and currently do not emit broker events or call real vendors. Department delivery is not implemented.

Quarantined scan batches create one durable `scan_operator_alerts` row per batch in the same transaction that records the corrupt chunk and marks the batch quarantined. The `/scans/quarantine` endpoint returns alert status and append-only review history. `POST /scans/batches/{batchId}/reviews` records an idempotent operator decision and acknowledges the alert. A rescan request does not mutate the quarantined object or reopen the batch; a replacement scan uses a new batch. Operator identity is supplied by the caller and is not authenticated in this local prototype.
