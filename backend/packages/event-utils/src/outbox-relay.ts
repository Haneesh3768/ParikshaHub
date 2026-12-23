import type { Pool } from 'pg';
import type { EventEnvelope } from '@pariksha/contracts';
import {
  claimPendingOutboxEvents,
  markOutboxFailed,
  markOutboxPublished,
  withTransaction,
} from '@pariksha/database';
import type { Logger, ServiceMetrics } from '@pariksha/observability';
import type { RabbitMqClient } from './rabbitmq.js';

export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private inFlightFlush: Promise<{ published: number; failed: number }> | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly rmq: RabbitMqClient,
    private readonly logger: Logger,
    private readonly metrics?: ServiceMetrics,
  ) {}

  async flushOnce(batchSize: number = 50): Promise<{ published: number; failed: number }> {
    if (this.inFlightFlush) {
      return this.inFlightFlush;
    }
    const run = this.executeFlush(batchSize);
    this.inFlightFlush = run;
    try {
      return await run;
    } finally {
      this.inFlightFlush = null;
    }
  }

  private async executeFlush(batchSize: number): Promise<{ published: number; failed: number }> {
    let published = 0;
    let failed = 0;
    const pending = await withTransaction(this.pool, (client) =>
      claimPendingOutboxEvents(client, this.schema, batchSize),
    );

    // Commit the claim transaction before touching RabbitMQ. If a relay races another
    // replica, duplicate delivery is safe because consumers deduplicate event IDs.
    for (const record of pending) {
      const envelope: EventEnvelope = {
        eventId: record.id,
        eventType: record.eventType,
        schemaVersion: record.schemaVersion,
        occurredAt: record.createdAt.toISOString(),
        producer: record.producer,
        correlationId: record.correlationId,
        traceId: record.traceId,
        idempotencyKey: record.idempotencyKey,
        payload: record.payload,
      };

      try {
        const priority =
          typeof record.payload.priority === 'number'
            ? Math.max(0, Math.min(10, Math.round(record.payload.priority)))
            : undefined;
        const routingKey =
          typeof record.payload.routingKey === 'string' ? record.payload.routingKey : undefined;
        await this.rmq.publish(envelope, { priority, routingKey });
        await withTransaction(this.pool, (client) =>
          markOutboxPublished(client, this.schema, record.id),
        );
        this.metrics?.outboxEventsPublishedTotal.inc({
          service: record.producer,
          event_type: record.eventType,
        });
        published += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await withTransaction(this.pool, (client) =>
          markOutboxFailed(client, this.schema, record.id, message),
        );
        this.logger.warn(
          { eventId: record.id, eventType: record.eventType, err: message },
          'Outbox publish failed; scheduled retry',
        );
        failed += 1;
      }
    }

    return { published, failed };
  }

  startPolling(intervalMs: number = 500): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.inFlightFlush) return;
      void this.flushOnce().catch((err) => {
        this.logger.error({ err }, 'Outbox polling cycle failed');
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlightFlush) {
      await this.inFlightFlush.catch(() => undefined);
    }
  }
}
