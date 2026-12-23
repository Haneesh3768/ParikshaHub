import { EVENT_TYPES } from '@pariksha/contracts';
import { checkPostgresHealth, createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import {
  createJwksOrPemVerifier,
  createLogger,
  createServiceMetrics,
} from '@pariksha/observability';
import { createClockFromEnv, loadPaymentServiceEnv } from '@pariksha/shared-config';
import { createPaymentApp } from './app.js';
import { PrismaClient } from './generated/prisma/index.js';
import { PaymentProcessor } from './payment-processor.js';
import { HttpApplicationQueryClient, HttpPaymentGatewayClient } from './ports.js';

async function bootstrap(): Promise<void> {
  const env = loadPaymentServiceEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('payment-service', env.LOG_LEVEL);
  const metrics = createServiceMetrics('payment-service');

  const prisma = new PrismaClient({
    datasources: { db: { url: env.DATABASE_URL_PAYMENT } },
  });
  const pgPool = createPgPool(env.DATABASE_URL_PAYMENT, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);

  const tokenVerifier = await createJwksOrPemVerifier({
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    publicKeyPem: env.JWT_PUBLIC_KEY_PEM,
    jwksUrl: env.JWKS_URL,
    clock,
  });

  const outboxRelay = new OutboxRelay(pgPool, 'payment', rmq, logger, metrics);

  const gatewayClient = new HttpPaymentGatewayClient(
    env.PAYMENT_GATEWAY_SIM_URL,
    env.GATEWAY_REQUEST_TIMEOUT_MS,
  );
  const appQueryClient = new HttpApplicationQueryClient(
    env.CANDIDATE_EXAM_SERVICE_URL,
    env.INTERNAL_SERVICE_SECRET,
  );

  const processor = new PaymentProcessor(
    prisma,
    gatewayClient,
    appQueryClient,
    `${env.PAYMENT_SERVICE_PUBLIC_URL}/api/v1/payments/webhooks/gateway`,
    clock,
    () => {
      void outboxRelay
        .flushOnce()
        .catch((err) => logger.warn({ err }, 'Immediate outbox flush error'));
    },
  );

  const objectionRefundConsumer = new IdempotentConsumer({
    pool: pgPool,
    schema: 'payment',
    serviceName: 'payment-service',
    consumerGroup: 'payment-objection-refund-v1',
    queueName: 'payment.objection-refund.q',
    routingKeys: [EVENT_TYPES.OBJECTION_UPHELD],
    rmq,
    logger,
    metrics,
    handler: async (envelope) => {
      const objectionId = String(envelope.payload.objectionId ?? '');
      const applicationId = String(envelope.payload.applicationId ?? '');
      const amountPaise = Number(envelope.payload.amountPaise ?? 0);
      if (!objectionId || !applicationId || amountPaise <= 0) return;

      const intent = await prisma.paymentIntent.findFirst({
        where: { applicationId, purpose: 'APPLICATION_FEE', status: 'SUCCEEDED' },
        select: { id: true },
      });
      if (!intent) {
        logger.warn(
          { objectionId, applicationId },
          'No SUCCEEDED payment intent found for objection refund',
        );
        return;
      }

      await processor.processRefundOnce({
        paymentIntentId: intent.id,
        referenceId: objectionId,
        amountPaise,
        actorId: 'system-objection-refund',
        actorRole: 'FINANCE_ADMIN',
        correlationId: envelope.correlationId,
        traceId: envelope.traceId,
      });
    },
  });

  await objectionRefundConsumer.start();
  outboxRelay.startPolling(300);

  const app = createPaymentApp({
    prisma,
    processor,
    tokenVerifier,
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    clock,
    logger,
    metrics,
    checkHealth: async () => {
      const [pg, broker] = await Promise.all([checkPostgresHealth(pgPool), rmq.checkHealth()]);
      return { ok: pg.ok && broker.ok, details: { postgres: pg, rabbitmq: broker } };
    },
  });

  const server = app.listen(env.PAYMENT_SERVICE_PORT, () => {
    logger.info({ port: env.PAYMENT_SERVICE_PORT }, 'ParikshaHub payment-service listening');
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 15_000);
    forceTimer.unref?.();
    await outboxRelay.stop();
    await objectionRefundConsumer.stop();
    server.close(async () => {
      await Promise.allSettled([prisma.$disconnect(), pgPool.end(), rmq.close()]);
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
