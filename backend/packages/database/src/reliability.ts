import type { PoolClient } from 'pg';
import type { EventEnvelope } from '@pariksha/contracts';
import { assertValidSchemaName } from './pool.js';

export interface OutboxRecord {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  schemaVersion: number;
  idempotencyKey: string;
  correlationId: string;
  traceId: string;
  producer: string;
  payload: Record<string, unknown>;
  retryCount: number;
  createdAt: Date;
}

export interface AuditLogInput {
  actorId: string;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string;
  beforeDigest?: Record<string, unknown> | null;
  afterDigest?: Record<string, unknown> | null;
  reason?: string | null;
  correlationId: string;
  traceId: string;
}

/**
 * Generates DDL for mandatory reliability tables inside a bounded-context schema:
 * - outbox_events: Transactional Outbox
 * - processed_events: Idempotent Consumer deduplication
 * - audit_logs: Append-only immutable operational/security audit trail
 */
export function buildReliabilityTablesSql(schema: string): string {
  const s = assertValidSchemaName(schema);
  return `
CREATE TABLE IF NOT EXISTS "${s}".outbox_events (
  id UUID PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  schema_version INT NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  producer TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED')),
  retry_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  CONSTRAINT uq_${s}_outbox_idempotency UNIQUE (event_type, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_${s}_outbox_pending
  ON "${s}".outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS "${s}".processed_events (
  event_id UUID NOT NULL,
  consumer_group TEXT NOT NULL,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);

CREATE TABLE IF NOT EXISTS "${s}".audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  before_digest JSONB,
  after_digest JSONB,
  reason TEXT,
  correlation_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION "${s}".prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs in schema ${s} is append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_${s}_audit_immutable ON "${s}".audit_logs;
CREATE TRIGGER trg_${s}_audit_immutable
  BEFORE UPDATE OR DELETE ON "${s}".audit_logs
  FOR EACH ROW EXECUTE FUNCTION "${s}".prevent_audit_mutation();
`;
}

export async function enqueueOutboxEvent(
  client: PoolClient,
  schema: string,
  params: {
    aggregateType: string;
    aggregateId: string;
    envelope: EventEnvelope;
  },
): Promise<void> {
  const s = assertValidSchemaName(schema);
  const { envelope } = params;
  await client.query(
    `INSERT INTO "${s}".outbox_events (
      id, aggregate_type, aggregate_id, event_type, schema_version,
      idempotency_key, correlation_id, trace_id, producer, payload, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
    ON CONFLICT (event_type, idempotency_key) DO NOTHING`,
    [
      envelope.eventId,
      params.aggregateType,
      params.aggregateId,
      envelope.eventType,
      envelope.schemaVersion,
      envelope.idempotencyKey,
      envelope.correlationId,
      envelope.traceId,
      envelope.producer,
      JSON.stringify(envelope.payload),
      envelope.occurredAt,
    ],
  );
}

export async function claimPendingOutboxEvents(
  client: PoolClient,
  schema: string,
  batchSize: number = 50,
): Promise<OutboxRecord[]> {
  const s = assertValidSchemaName(schema);
  const res = await client.query<{
    id: string;
    aggregate_type: string;
    aggregate_id: string;
    event_type: string;
    schema_version: number;
    idempotency_key: string;
    correlation_id: string;
    trace_id: string;
    producer: string;
    payload: Record<string, unknown>;
    retry_count: number;
    created_at: Date;
  }>(
    `SELECT id, aggregate_type, aggregate_id, event_type, schema_version,
            idempotency_key, correlation_id, trace_id, producer, payload,
            retry_count, created_at
     FROM "${s}".outbox_events
     WHERE status = 'PENDING' AND next_attempt_at <= NOW()
     ORDER BY created_at ASC
     LIMIT $1
     FOR UPDATE SKIP LOCKED`,
    [batchSize],
  );

  return res.rows.map((row) => ({
    id: row.id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    schemaVersion: row.schema_version,
    idempotencyKey: row.idempotency_key,
    correlationId: row.correlation_id,
    traceId: row.trace_id,
    producer: row.producer,
    payload: row.payload,
    retryCount: row.retry_count,
    createdAt: row.created_at,
  }));
}

export async function markOutboxPublished(
  client: PoolClient,
  schema: string,
  eventId: string,
): Promise<void> {
  const s = assertValidSchemaName(schema);
  await client.query(
    `UPDATE "${s}".outbox_events
     SET status = 'PUBLISHED', published_at = NOW(), last_error = NULL
     WHERE id = $1`,
    [eventId],
  );
}

export async function markOutboxFailed(
  client: PoolClient,
  schema: string,
  eventId: string,
  errorMessage: string,
  maxRetries: number = 10,
): Promise<void> {
  const s = assertValidSchemaName(schema);
  await client.query(
    `UPDATE "${s}".outbox_events
     SET retry_count = retry_count + 1,
         last_error = $2,
         status = CASE WHEN retry_count + 1 >= $3 THEN 'FAILED' ELSE 'PENDING' END,
         next_attempt_at = NOW() + (LEAST(POWER(2, retry_count), 60) * INTERVAL '1 second')
     WHERE id = $1`,
    [eventId, errorMessage.slice(0, 1000), maxRetries],
  );
}

/**
 * Returns true if this consumerGroup has NOT seen eventId before (safe to process),
 * or false if it is a duplicate delivery (skip business side effects and ACK).
 */
export async function tryRecordProcessedEvent(
  client: PoolClient,
  schema: string,
  eventId: string,
  consumerGroup: string,
  eventType: string,
): Promise<boolean> {
  const s = assertValidSchemaName(schema);
  const res = await client.query(
    `INSERT INTO "${s}".processed_events (event_id, consumer_group, event_type)
     VALUES ($1, $2, $3)
     ON CONFLICT (event_id, consumer_group) DO NOTHING
     RETURNING event_id`,
    [eventId, consumerGroup, eventType],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function writeAuditLog(
  client: PoolClient,
  schema: string,
  entry: AuditLogInput,
): Promise<void> {
  const s = assertValidSchemaName(schema);
  await client.query(
    `INSERT INTO "${s}".audit_logs (
      actor_id, actor_role, action, target_type, target_id,
      before_digest, after_digest, reason, correlation_id, trace_id
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)`,
    [
      entry.actorId,
      entry.actorRole,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.beforeDigest ? JSON.stringify(entry.beforeDigest) : null,
      entry.afterDigest ? JSON.stringify(entry.afterDigest) : null,
      entry.reason ?? null,
      entry.correlationId,
      entry.traceId,
    ],
  );
}
