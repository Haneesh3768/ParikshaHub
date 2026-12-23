import { Redis } from 'ioredis';
import { createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics, startMetricsServer } from '@pariksha/observability';
import { createClockFromEnv, loadAdmitCardWorkerEnv } from '@pariksha/shared-config';
import { AdmitCardStorage } from './storage.js';
import { AdmitCardWorkerProcessor } from './worker.js';

export { renderAdmitCardPdf, type AdmitCardRenderInput } from './pdf-generator.js';
export { AdmitCardStorage, type MinioCardStorageConfig } from './storage.js';
export {
  AdmitCardWorkerProcessor,
  type ProcessCardJobOptions,
  type ProcessCardJobResult,
} from './worker.js';

async function bootstrap(): Promise<void> {
  const env = loadAdmitCardWorkerEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('admit-card-worker', env.LOG_LEVEL);
  const metrics = createServiceMetrics('admit-card-worker');
  const metricsServer = startMetricsServer(metrics, env.ADMIT_CARD_WORKER_METRICS_PORT);

  const pool = createPgPool(env.DATABASE_URL_ADMIT_CARD, 16);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  redis.on('error', (err) => {
    logger.warn({ err: err.message }, 'Admit-card worker Redis client error');
  });
  await redis.connect().catch((err) => {
    logger.warn({ err }, 'Redis optional cache unavailable at worker startup');
  });

  const storage = new AdmitCardStorage({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
    docsBucket: env.MINIO_BUCKET_DOCS,
    cardsBucket: env.MINIO_BUCKET_CARDS,
  });

  const processor = new AdmitCardWorkerProcessor(
    pool,
    storage,
    env.ADMIT_CARD_QR_SECRET,
    clock,
    logger,
    metrics,
    redis,
  );
  const outboxRelay = new OutboxRelay(pool, 'admit_card', rmq, logger, metrics);

  const urgentConsumer = new IdempotentConsumer({
    pool,
    schema: 'admit_card',
    serviceName: 'admit-card-worker',
    consumerGroup: 'admit-card-urgent-v1',
    queueName: 'admit-card.urgent.q',
    routingKeys: ['admit_card.job.requested.urgent'],
    maxPriority: 10,
    prefetch: 4,
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const jobId = String(envelope.payload.jobId ?? '');
      if (!jobId) return;
      logger.info(
        { jobId, priority: envelope.payload.priority },
        'Processing URGENT admit card job',
      );
      await processor.processJob(jobId, { batchSize: env.ADMIT_CARD_BATCH_SIZE });
      void outboxRelay.flushOnce().catch((err) => logger.warn({ err }, 'Outbox flush error'));
    },
  });

  const bulkConsumer = new IdempotentConsumer({
    pool,
    schema: 'admit_card',
    serviceName: 'admit-card-worker',
    consumerGroup: 'admit-card-bulk-v1',
    queueName: 'admit-card.bulk.q',
    routingKeys: ['admit_card.job.requested.bulk'],
    prefetch: 1,
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const jobId = String(envelope.payload.jobId ?? '');
      if (!jobId) return;
      logger.info({ jobId }, 'Processing BULK admit card job');
      await processor.processJob(jobId, { batchSize: env.ADMIT_CARD_BATCH_SIZE });
      void outboxRelay.flushOnce().catch((err) => logger.warn({ err }, 'Outbox flush error'));
    },
  });

  await Promise.all([urgentConsumer.start(), bulkConsumer.start()]);
  outboxRelay.startPolling(500);
  logger.info('ParikshaHub admit-card-worker listening on urgent & bulk queues');

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 15_000);
    forceTimer.unref?.();
    await outboxRelay.stop();
    await Promise.all([urgentConsumer.stop(), bulkConsumer.stop()]);
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    await Promise.allSettled([redis.quit(), pool.end(), rmq.close()]);
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('admit-card-worker\\src\\index.ts') ||
    process.argv[1].endsWith('admit-card-worker/src/index.ts') ||
    process.argv[1].endsWith('admit-card-worker\\dist\\index.js') ||
    process.argv[1].endsWith('admit-card-worker/dist/index.js'));

if (isEntrypoint) {
  void bootstrap();
}
