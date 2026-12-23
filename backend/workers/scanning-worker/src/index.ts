import { createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics, startMetricsServer } from '@pariksha/observability';
import { createClockFromEnv, loadScanningWorkerEnv } from '@pariksha/shared-config';
import { SheetObjectStorage } from './storage.js';
import { ScanningWorkerProcessor } from './worker.js';

export { SheetObjectStorage, type SheetStorageConfig } from './storage.js';
export { ScanningWorkerProcessor, type ProcessBatchResult } from './worker.js';

async function bootstrap(): Promise<void> {
  const env = loadScanningWorkerEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('scanning-worker', env.LOG_LEVEL);
  const metrics = createServiceMetrics('scanning-worker');
  const metricsServer = startMetricsServer(metrics, env.SCANNING_WORKER_METRICS_PORT);

  const pool = createPgPool(env.DATABASE_URL_SCANNING, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const storage = new SheetObjectStorage({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
    bucket: env.MINIO_BUCKET_SHEETS,
  });

  const processor = new ScanningWorkerProcessor(pool, storage, clock, logger, metrics);
  const outboxRelay = new OutboxRelay(pool, 'scanning', rmq, logger, metrics);

  const consumer = new IdempotentConsumer({
    pool,
    schema: 'scanning',
    serviceName: 'scanning-worker',
    consumerGroup: 'scanning-worker-ingest-v1',
    queueName: 'scanning.batch.ingest.q',
    routingKeys: ['scanning.batch.ingest_requested'],
    prefetch: 4,
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const batchId = String(envelope.payload.batchId ?? '');
      if (!batchId) return;
      logger.info({ batchId }, 'Processing scanning batch');
      await processor.processBatch(batchId);
      void outboxRelay.flushOnce().catch((err) => logger.warn({ err }, 'Outbox flush error'));
    },
  });

  await consumer.start();
  outboxRelay.startPolling(500);
  logger.info('ParikshaHub scanning-worker listening on scanning.batch.ingest.q');

  const shutdown = async (): Promise<void> => {
    outboxRelay.stop();
    await consumer.stop();
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    await Promise.allSettled([pool.end(), rmq.close()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('scanning-worker\\src\\index.ts') ||
    process.argv[1].endsWith('scanning-worker/src/index.ts') ||
    process.argv[1].endsWith('scanning-worker\\dist\\index.js') ||
    process.argv[1].endsWith('scanning-worker/dist/index.js'));

if (isEntrypoint) {
  void bootstrap();
}
