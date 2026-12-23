import { Redis } from 'ioredis';
import { EVENT_TYPES } from '@pariksha/contracts';
import { checkPostgresHealth, createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import {
  createJwksOrPemVerifier,
  createLogger,
  createServiceMetrics,
} from '@pariksha/observability';
import { createClockFromEnv, loadResultServiceEnv } from '@pariksha/shared-config';
import { createResultApp } from './app.js';
import { ResultService } from './result-engine.js';

async function bootstrap(): Promise<void> {
  const env = loadResultServiceEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('result-service', env.LOG_LEVEL);
  const metrics = createServiceMetrics('result-service');

  const pool = createPgPool(env.DATABASE_URL_RESULT, 15);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect().catch((err) => {
    logger.warn({ err }, 'Redis optional cache unavailable at result-service startup');
  });

  const tokenVerifier = await createJwksOrPemVerifier({
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    publicKeyPem: env.JWT_PUBLIC_KEY_PEM,
    jwksUrl: env.JWKS_URL,
    clock,
  });

  const outboxRelay = new OutboxRelay(pool, 'result', rmq, logger, metrics);
  const service = new ResultService(pool, clock, redis, () => {
    void outboxRelay.flushOnce().catch((err) => logger.warn({ err }, 'Result outbox flush error'));
  });

  const gateConsumer = new IdempotentConsumer({
    pool,
    schema: 'result',
    serviceName: 'result-service',
    consumerGroup: 'result-reconciliation-gate-v1',
    queueName: 'result.reconciliation.q',
    routingKeys: [EVENT_TYPES.ATTENDANCE_SHIFT_RECONCILED],
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const shiftCode = String(envelope.payload.shiftCode ?? '');
      const state = String(envelope.payload.state ?? 'RECONCILED_FINAL');
      const finalizedAt =
        typeof envelope.payload.finalizedAt === 'string' ? envelope.payload.finalizedAt : undefined;
      if (shiftCode) {
        await service.recordShiftReconciled(shiftCode, state, finalizedAt);
      }
    },
  });

  await gateConsumer.start();
  outboxRelay.startPolling(300);

  const app = createResultApp({
    pool,
    service,
    tokenVerifier,
    clock,
    logger,
    metrics,
    checkHealth: async () => {
      const [pg, broker] = await Promise.all([checkPostgresHealth(pool), rmq.checkHealth()]);
      return { ok: pg.ok && broker.ok, details: { resultDb: pg, rabbitmq: broker } };
    },
  });

  const server = app.listen(env.RESULT_SERVICE_PORT, () => {
    logger.info({ port: env.RESULT_SERVICE_PORT }, 'ParikshaHub result-service listening');
  });

  const shutdown = async (): Promise<void> => {
    outboxRelay.stop();
    await gateConsumer.stop();
    server.close(async () => {
      await Promise.allSettled([redis.quit(), pool.end(), rmq.close()]);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
