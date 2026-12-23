import { Redis } from 'ioredis';
import { createPgPool } from '@pariksha/database';
import { RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { createClockFromEnv, loadGatewayEnv } from '@pariksha/shared-config';
import { createGatewayApp } from './app.js';
import { JwtService } from './auth/jwt.js';
import { createMinioClient, createReadinessProbes } from './infra/probes.js';

async function bootstrap(): Promise<void> {
  const env = loadGatewayEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('api-gateway', env.LOG_LEVEL);
  const metrics = createServiceMetrics('api-gateway');

  const pgPool = createPgPool(env.DATABASE_URL_HEALTH, 5);
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
  });
  redis.on('error', (err) => {
    logger.warn({ err: err.message }, 'Redis connection warning');
  });

  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const s3 = createMinioClient({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
  });

  const jwtService = await JwtService.create(
    {
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      privateKeyPem: env.JWT_PRIVATE_KEY_PEM,
      publicKeyPem: env.JWT_PUBLIC_KEY_PEM,
      allowEphemeralDevKey: env.NODE_ENV !== 'production',
    },
    clock,
  );

  const probes = createReadinessProbes({
    pgPool,
    redis,
    rmq,
    s3,
    requiredBuckets: [env.MINIO_BUCKET_DOCS, env.MINIO_BUCKET_CARDS, env.MINIO_BUCKET_SHEETS],
  });

  const app = createGatewayApp({
    clock,
    scaleProfile: env.SCALE_PROFILE,
    corsOrigin: env.CORS_ORIGIN,
    enableDevAuth: env.ENABLE_DEV_AUTH,
    nodeEnv: env.NODE_ENV,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
    rateLimitMaxRequests: env.RATE_LIMIT_MAX_REQUESTS,
    jwtService,
    probes,
    redis,
    logger,
    metrics,
    serviceUrls: {
      candidateExam: env.CANDIDATE_EXAM_SERVICE_URL,
      payment: env.PAYMENT_SERVICE_URL,
      evaluation: env.EVALUATION_SERVICE_URL,
      result: env.RESULT_SERVICE_URL,
      notification: env.NOTIFICATION_SERVICE_URL,
      paymentGatewaySim: env.PAYMENT_GATEWAY_SIM_URL,
      scanningHubSim: env.SCANNING_HUB_SIM_URL,
      notificationSim: env.NOTIFICATION_SIM_URL,
      internalServiceSecret: env.INTERNAL_SERVICE_SECRET,
    },
  });

  const server = app.listen(env.API_GATEWAY_PORT, () => {
    logger.info(
      { port: env.API_GATEWAY_PORT, scaleProfile: env.SCALE_PROFILE },
      'ParikshaHub API Gateway listening',
    );
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutting down API Gateway gracefully');
    server.close(async () => {
      await Promise.allSettled([pgPool.end(), redis.quit(), rmq.close()]);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void bootstrap();
