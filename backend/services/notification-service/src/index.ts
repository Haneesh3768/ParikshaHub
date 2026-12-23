import { EVENT_TYPES } from '@pariksha/contracts';
import { checkPostgresHealth, createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import {
  createJwksOrPemVerifier,
  createLogger,
  createServiceMetrics,
} from '@pariksha/observability';
import { createClockFromEnv, loadNotificationServiceEnv } from '@pariksha/shared-config';
import { createNotificationApp } from './app.js';
import { HttpNotificationProviderAdapter, NotificationEngine } from './notification-engine.js';

async function bootstrap(): Promise<void> {
  const env = loadNotificationServiceEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('notification-service', env.LOG_LEVEL);
  const metrics = createServiceMetrics('notification-service');
  const tokenVerifier = await createJwksOrPemVerifier({
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    publicKeyPem: env.JWT_PUBLIC_KEY_PEM,
    jwksUrl: env.JWKS_URL,
    clock,
  });

  const pool = createPgPool(env.DATABASE_URL_NOTIFICATION, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const adapter = new HttpNotificationProviderAdapter(env.NOTIFICATION_SIM_URL);
  const engine = new NotificationEngine(pool, adapter, clock);
  const outboxRelay = new OutboxRelay(pool, 'notification', rmq, logger, metrics);

  const resultConsumer = new IdempotentConsumer({
    pool,
    schema: 'notification',
    serviceName: 'notification-service',
    consumerGroup: 'notification-results-v1',
    queueName: 'notification.results.q',
    routingKeys: [EVENT_TYPES.RESULT_PUBLISHED, EVENT_TYPES.RESULT_REVISED],
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const revisionNumber = Number(envelope.payload.revisionNumber ?? 1);
      const depts = Array.isArray(envelope.payload.affectedDepartments)
        ? envelope.payload.affectedDepartments.map(String)
        : [];
      if (depts.length > 0) {
        await engine.enqueueDepartmentWebhooks(revisionNumber, depts, envelope.payload);
        void engine.dispatchPendingDepartmentWebhooks(false).catch(() => undefined);
      }
    },
  });

  await resultConsumer.start();
  outboxRelay.startPolling(1000);

  let dispatchRunning = false;
  const dispatchTimer = setInterval(() => {
    if (dispatchRunning) return;
    dispatchRunning = true;
    void (async () => {
      try {
        await engine.dispatchPendingSms(100);
        await engine.reconcilePendingDlrs(false);
        await engine.dispatchPendingWhatsApp(100);
        await engine.dispatchPendingDepartmentWebhooks(false);
      } catch (err) {
        logger.warn({ err }, 'Notification dispatch loop cycle failed');
      } finally {
        dispatchRunning = false;
      }
    })();
  }, 5_000);
  dispatchTimer.unref?.();

  const app = createNotificationApp({
    pool,
    engine,
    clock,
    logger,
    metrics,
    tokenVerifier,
    nodeEnv: env.NODE_ENV,
    checkHealth: async () => {
      const [pg, broker] = await Promise.all([checkPostgresHealth(pool), rmq.checkHealth()]);
      return { ok: pg.ok && broker.ok, details: { notificationDb: pg, rabbitmq: broker } };
    },
  });

  const server = app.listen(env.NOTIFICATION_SERVICE_PORT, () => {
    logger.info(
      { port: env.NOTIFICATION_SERVICE_PORT },
      'ParikshaHub notification-service listening',
    );
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 15_000);
    forceTimer.unref?.();
    clearInterval(dispatchTimer);
    await outboxRelay.stop();
    await resultConsumer.stop();
    server.close(async () => {
      await Promise.allSettled([pool.end(), rmq.close()]);
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
