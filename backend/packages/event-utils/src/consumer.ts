import type { Pool, PoolClient } from 'pg';
import type { ConsumeMessage } from 'amqplib';
import { EventEnvelopeSchema, type EventEnvelope } from '@pariksha/contracts';
import { tryRecordProcessedEvent, withTransaction } from '@pariksha/database';
import { runWithTraceContext, type Logger, type ServiceMetrics } from '@pariksha/observability';
import type { RabbitMqClient } from './rabbitmq.js';
import type { EventUpcasterRegistry } from './upcaster.js';

export interface ConsumerConfig {
  pool: Pool;
  schema: string;
  serviceName: string;
  consumerGroup: string;
  queueName: string;
  routingKeys: string[];
  prefetch?: number;
  retryDelaysMs?: number[];
  maxPriority?: number;
  targetSchemaVersion?: number;
  upcasters?: EventUpcasterRegistry;
  rmq: RabbitMqClient;
  logger: Logger;
  metrics?: ServiceMetrics;
  handler: (envelope: EventEnvelope, txClient: PoolClient) => Promise<void>;
}

export class IdempotentConsumer {
  private consumerTag: string | null = null;
  private unregisterReconnect: (() => void) | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;

  constructor(private readonly config: ConsumerConfig) {}

  async start(): Promise<void> {
    this.stopping = false;
    await this.subscribe();
    if (!this.unregisterReconnect) {
      this.unregisterReconnect = this.config.rmq.onReconnect(async () => {
        if (this.stopping) return;
        this.consumerTag = null;
        await this.subscribe();
      });
    }
  }

  private async subscribe(): Promise<void> {
    const retryDelays = this.config.retryDelaysMs ?? [10_000, 60_000, 300_000];
    const retryQueues = await this.config.rmq.declareTopology({
      queueName: this.config.queueName,
      routingKeys: this.config.routingKeys,
      retryDelaysMs: retryDelays,
      maxPriority: this.config.maxPriority,
    });

    const channel = await this.config.rmq.getConsumerChannel();
    await channel.prefetch(this.config.prefetch ?? 20);

    const { consumerTag } = await channel.consume(
      this.config.queueName,
      (msg) => {
        if (!msg) return;
        const task = this.handleRawMessage(msg, retryQueues).catch((err) => {
          this.config.logger.error(
            { err: err instanceof Error ? err.message : String(err), queue: this.config.queueName },
            'Unhandled error in RabbitMQ consumer wrapper',
          );
        });
        this.inFlight.add(task);
        void task.finally(() => {
          this.inFlight.delete(task);
        });
      },
      { noAck: false },
    );

    this.consumerTag = consumerTag;
  }

  private async handleRawMessage(msg: ConsumeMessage, retryQueues: string[]): Promise<void> {
    const channel = await this.config.rmq.getConsumerChannel();

    let envelope: EventEnvelope;
    try {
      const parsedJson = JSON.parse(msg.content.toString('utf8')) as unknown;
      const validated = EventEnvelopeSchema.parse(parsedJson);
      envelope =
        this.config.upcasters && this.config.targetSchemaVersion
          ? this.config.upcasters.upcast(validated, this.config.targetSchemaVersion)
          : validated;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.config.logger.error(
        { reason },
        'Malformed or un-upcastable event routed straight to DLQ',
      );
      await this.config.rmq.sendToDlq(this.config.queueName, msg, reason);
      channel.ack(msg);
      return;
    }

    await runWithTraceContext(
      { correlationId: envelope.correlationId, traceId: envelope.traceId },
      async () => {
        try {
          const outcome = await withTransaction(this.config.pool, async (client) => {
            const isFresh = await tryRecordProcessedEvent(
              client,
              this.config.schema,
              envelope.eventId,
              this.config.consumerGroup,
              envelope.eventType,
            );
            if (!isFresh) {
              return 'duplicate' as const;
            }
            await this.config.handler(envelope, client);
            return 'processed' as const;
          });

          this.config.metrics?.eventsProcessedTotal.inc({
            service: this.config.serviceName,
            event_type: envelope.eventType,
            outcome,
          });

          if (outcome === 'duplicate') {
            this.config.logger.info(
              { eventId: envelope.eventId, eventType: envelope.eventType },
              'Duplicate event ignored idempotently',
            );
          }

          channel.ack(msg);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          const currentRetry = Number(msg.properties.headers?.['x-retry-count'] ?? 0);

          this.config.metrics?.eventsProcessedTotal.inc({
            service: this.config.serviceName,
            event_type: envelope.eventType,
            outcome: 'failed',
          });

          if (currentRetry < retryQueues.length) {
            const targetRetryQueue = retryQueues[currentRetry]!;
            this.config.logger.warn(
              {
                eventId: envelope.eventId,
                eventType: envelope.eventType,
                retryAttempt: currentRetry + 1,
                targetRetryQueue,
                err: reason,
              },
              'Consumer handler failed; routing message to retry queue',
            );
            await this.config.rmq.sendToQueue(targetRetryQueue, msg, {
              'x-retry-count': currentRetry + 1,
              'x-last-error': reason.slice(0, 500),
            });
          } else {
            this.config.logger.error(
              { eventId: envelope.eventId, eventType: envelope.eventType, err: reason },
              'Consumer retries exhausted; moving message to DLQ',
            );
            await this.config.rmq.sendToDlq(this.config.queueName, msg, reason);
          }

          channel.ack(msg);
        }
      },
    );
  }

  async stop(drainTimeoutMs: number = 10_000): Promise<void> {
    this.stopping = true;
    this.unregisterReconnect?.();
    this.unregisterReconnect = null;
    if (this.consumerTag) {
      try {
        const channel = await this.config.rmq.getConsumerChannel();
        await channel.cancel(this.consumerTag);
      } catch {
        // ignore if channel already closed
      }
      this.consumerTag = null;
    }
    if (this.inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlight)),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, drainTimeoutMs);
          t.unref?.();
        }),
      ]);
    }
  }
}
