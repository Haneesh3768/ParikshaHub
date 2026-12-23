# Event-Driven Architecture & Contracts — ParikshaHub

## 1. RabbitMQ Topology (`@pariksha/event-utils`)

- **Primary Exchange:** `pariksha.events` (`topic`, durable)
- **Dead-Letter Exchange:** `pariksha.dlx` (`direct`, durable)
- **Queue Pattern:** `<queueName>` + TTL retry queues (`<queueName>.retry.10000ms`, `.retry.60000ms`, `.retry.300000ms`) + `<queueName>.dlq`.
- **Priority Queues:** `x-max-priority: 10` on `admit-card.urgent.q` vs bulk generation queues.

## 2. Standard Event Envelope (`EventEnvelopeSchema`)

```json
{
  "eventId": "uuid",
  "eventType": "payment.succeeded",
  "schemaVersion": 1,
  "occurredAt": "2026-12-22T10:00:00.000Z",
  "producer": "payment-service",
  "correlationId": "req-uuid",
  "traceId": "trace-uuid",
  "idempotencyKey": "pay:intent-uuid",
  "payload": {}
}
```

## 3. Domain Event Catalog

| Event Type                              | Producer                                 | Consumer Queue & Schema                                                                 | Idempotency Key                        | Payload Highlights                                                                                                        |
| :-------------------------------------- | :--------------------------------------- | :-------------------------------------------------------------------------------------- | :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| `candidate.photo.updated`               | `candidate-exam-service` (`application`) | `admit-card.projection.q` (`admit_card`) -> `admit-card.urgent.q`                       | `photo:{candidateId}:v{photoVersion}`  | `candidateId`, `photoVersion`, `photoObjectKey`, `photoSha256`                                                            |
| `application.submitted`                 | `candidate-exam-service` (`application`) | `examination.eligibility.q` (`examination`), `admit-card.projection.q` (`admit_card`)   | `app:{applicationId}`                  | `applicationId`, `candidateId`, `applicationNumber`, `districtPreferences`, `accessibilitySnapshot`, `status`             |
| `payment.succeeded`                     | `payment-service` (`payment`)            | `candidate-exam.payment.q` (`application`), `examination.eligibility.q` (`examination`) | `pay:{paymentIntentId}`                | `paymentIntentId`, `applicationId`, `candidateId`, `purpose`, `amountPaise`, `gatewayOrderId`, `gatewayTxId`, `paidAt`    |
| `payment.refunded`                      | `payment-service` (`payment`)            | Refund accounting / notification consumers                                              | `payment-refund:{refundId}`            | `refundId`, `paymentIntentId`, `applicationId`, `candidateId`, `purpose`, `referenceId`, `amountPaise`, `gatewayRefundId` |
| `examination.allocation.run_requested`  | `candidate-exam-service` (`examination`) | `examination.allocation.q` (`examination`)                                              | `alloc-req:{runId}`                    | `runId`, `snapshotId`, `runMode`, `totalCandidates`                                                                       |
| `examination.allocation.completed`      | `allocation-worker` (`examination`)      | _(Future Notifications / Audit)_                                                        | `alloc-done:{runId}`                   | `runId`, `runMode`, `totalAllocated`, `outputResultHash`, `completedAt`                                                   |
| `examination.centre.cancelled`          | `candidate-exam-service` (`examination`) | `admit-card.projection.q` (`admit_card`)                                                | `centre-cancel:{centreId}`             | `cancelledCentreId`, `centreCode`, `affectedCount`, `affectedApplicationIds`, `reallocationStatus`                        |
| `examination.capacity.shortfall_raised` | `candidate-exam-service` (`examination`) | `admit-card.projection.q` (`admit_card`)                                                | `shortfall:{exceptionId}`              | `exceptionId`, `cancelledCentreId`, `centreCode`, `shortfallTotal`, `shortfallAccessible`                                 |
| `admit_card.job.requested`              | `candidate-exam-service` (`admit_card`)  | `admit-card.urgent.q` (`priority = 10`) / `admit-card.bulk.q` (`priority = 1`)          | `card-job:{jobId}` / `photo-regen:...` | `jobId`, `jobMode`, `priority`, `routingKey`, `totalCards`                                                                |
| `admit_card.generated`                  | `admit-card-worker` (`admit_card`)       | _(Future Notifications / Audit)_                                                        | `card-gen:{applicationId}:v{ver}`      | `cardId`, `cardNumber`, `cardVersion`, `pdfObjectKey`, `pdfSha256`, `photoVersion`, `allocationVersion`                   |
| `admit_card.invalidated`                | `admit-card-worker` / `candidate-exam`   | _(Future Notifications / Audit)_                                                        | `card-inv:{cardId}`                    | `cardId`, `applicationId`, `reason`, `replacedByCardId`                                                                   |
| `scanning.batch.ingest_requested`       | `evaluation-service` (`scanning`)        | `scanning.batch.ingest.q` (`scanning-worker`)                                           | `scan-ingest:{batchId}`                | `batchId`                                                                                                                 |
| `sheet.ingested`                        | `scanning-worker` / `evaluation-service` | `scoring.projections.q` (`scoring-worker`)                                              | `sheet-ingested:{imageSha256}`         | `sheetId`, `sheetCode`, `applicationId`, `candidateId`, `shiftCode`, `imageObjectKey`, `imageSha256`, `responses`         |
| `attendance.recorded`                   | `evaluation-service` (`scanning`)        | `scoring.projections.q` (`scoring-worker`)                                              | `att:{applicationId}:{status}:{ts}`    | `applicationId`, `candidateId`, `centreCode`, `shiftCode`, `status`                                                       |
| `attendance.shift.reconciled`           | `evaluation-service` (`scanning`)        | `result.reconciliation.q` (`result-service`)                                            | `shift-reconciled:{shiftCode}:{ts}`    | `shiftCode`, `allocatedCount`, `presentCount`, `absentCount`, `sheetCount`, `state` (`RECONCILED_FINAL`)                  |
| `answer_key.revised`                    | `evaluation-service` (`scoring`)         | _(Audit / Ops)_                                                                         | `key-rev:{shiftCode}:v{ver}`           | `answerKeyId`, `shiftCode`, `version`, `droppedQuestions`                                                                 |
| `scoring.job.requested`                 | `evaluation-service` (`scoring`)         | `scoring.jobs.q` (`scoring-worker`)                                                     | `scoring-job:{jobId}`                  | `jobId`, `shiftCode`, `answerKeyVersion`, `scoringVersion`, `totalSheets`                                                 |
| `objection.upheld`                      | `evaluation-service` (`scoring`)         | _(Payment Service Refund Consumer)_                                                     | `obj-refund:{objectionId}`             | `objectionId`, `applicationId`, `candidateId`, `amountPaise`, `reason`                                                    |
| `scores.finalized`                      | `scoring-worker` (`scoring`)             | `result-service` (Score Snapshots)                                                      | `scores-final:{shift}:k{kv}:s{sv}`     | `jobId`, `shiftCode`, `answerKeyVersion`, `scoringVersion`, `processedCount`, `flaggedAbsentCount`, `outputHash`          |
| `result.published`                      | `result-service` (`result`)              | `notification.results.q` (`notification-service`)                                       | `result-pub:v1`                        | `revisionId`, `revisionNumber`, `meritHash`, `totalCandidates`, `affectedDepartments`, `publishedAt`                      |
| `result.revised`                        | `result-service` (`result`)              | `notification.results.q` (`notification-service`)                                       | `result-pub:v{rev}`                    | `revisionId`, `revisionNumber`, `meritHash`, `totalCandidates`, `affectedDepartments`, `publishedAt`                      |

## 4. Schema Evolution & Upcasting

`EventUpcasterRegistry` contains deterministic `v1` to newer-version transformations and is exercised by unit and scenario tests. Rolling deployments against mixed production versions have not been demonstrated in this repository.
