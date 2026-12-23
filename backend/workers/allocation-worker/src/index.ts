import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPostgresHealth, createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics, startMetricsServer } from '@pariksha/observability';
import { createClockFromEnv, loadAllocationWorkerEnv } from '@pariksha/shared-config';
import { AllocationWorkerProcessor } from './worker.js';

export * from './allocator.js';
export * from './worker.js';

async function bootstrap(): Promise<void> {
  const env = loadAllocationWorkerEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('allocation-worker', env.LOG_LEVEL);
  const metrics = createServiceMetrics('allocation-worker');
  const metricsServer = startMetricsServer(metrics, env.ALLOCATION_WORKER_METRICS_PORT);

  const pool = createPgPool(env.DATABASE_URL_EXAMINATION, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);

  const health = await checkPostgresHealth(pool);
  if (!health.ok) {
    logger.fatal({ error: health.error }, 'Cannot connect to examination database');
    process.exit(1);
  }

  const outboxRelay = new OutboxRelay(pool, 'examination', rmq, logger, metrics);
  const processor = new AllocationWorkerProcessor(pool, clock, logger, metrics, () => {
    void outboxRelay.flushOnce().catch((err) => logger.warn({ err }, 'Outbox flush warning'));
  });

  const consumer = new IdempotentConsumer({
    pool,
    schema: 'examination',
    serviceName: 'allocation-worker',
    consumerGroup: 'allocation-worker-v1',
    queueName: 'examination.allocation.q',
    routingKeys: ['examination.allocation.run_requested'],
    prefetch: 1,
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const runId = String(envelope.payload.runId ?? '');
      if (!runId) {
        throw new Error('examination.allocation.run_requested missing runId');
      }
      await processor.processRun(runId, { batchSize: env.ALLOCATION_BATCH_SIZE });
    },
  });

  await consumer.start();
  outboxRelay.startPolling(500);
  logger.info({ batchSize: env.ALLOCATION_BATCH_SIZE }, 'ParikshaHub allocation-worker ready');

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 15_000);
    forceTimer.unref?.();
    await outboxRelay.stop();
    await consumer.stop();
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    await Promise.allSettled([pool.end(), rmq.close()]);
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1]!)).href;
if (isMain && !process.env.VITEST) {
  void bootstrap();
}
