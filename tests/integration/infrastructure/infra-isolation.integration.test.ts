import crypto from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@pariksha/contracts';
import {
  buildReliabilityTablesSql,
  createPgPool,
  enqueueOutboxEvent,
  withTransaction,
  writeAuditLog,
} from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock, loadGatewayEnv } from '@pariksha/shared-config';
import { createGatewayApp } from '../../../backend/services/api-gateway/src/app.js';
import { JwtService } from '../../../backend/services/api-gateway/src/auth/jwt.js';
import {
  createMinioClient,
  createReadinessProbes,
} from '../../../backend/services/api-gateway/src/infra/probes.js';

describe('Infrastructure Integration — Live Postgres, Redis, RabbitMQ, MinIO & Gateway', () => {
  const env = loadGatewayEnv();
  const appPool = createPgPool(
    process.env.DATABASE_URL_APPLICATION ??
      'postgresql://svc_application:dev_app_change_me@localhost:5433/pariksha_hub?schema=application',
    5,
  );
  const examPool = createPgPool(
    process.env.DATABASE_URL_EXAMINATION ??
      'postgresql://svc_examination:dev_exam_change_me@localhost:5433/pariksha_hub?schema=examination',
    5,
  );
  const healthPool = createPgPool(env.DATABASE_URL_HEALTH, 3);
  const migrationPool = createPgPool(
    process.env.DATABASE_URL_MIGRATION ??
      'postgresql://pariksha_migrator:dev_migrator_change_me@localhost:5433/pariksha_hub',
    2,
  );
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true });
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const s3 = createMinioClient({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
  });

  beforeAll(async () => {
    await migrationPool.query(buildReliabilityTablesSql('application'));
    await migrationPool.query(buildReliabilityTablesSql('examination'));
  });

  afterAll(async () => {
    await Promise.allSettled([
      appPool.end(),
      examPool.end(),
      migrationPool.end(),
      healthPool.end(),
      redis.quit(),
      rmq.close(),
    ]);
  });

  it('enforces cross-schema PostgreSQL isolation and append-only audit_logs triggers', async () => {
    // 1. Cross-schema read by svc_application into examination schema must fail
    await expect(
      appPool.query('SELECT COUNT(*) FROM examination.processed_events'),
    ).rejects.toThrow(/permission denied/i);

    // 2. Append-only audit_logs accepts INSERT and blocks UPDATE & DELETE
    await withTransaction(appPool, async (client) => {
      await writeAuditLog(client, 'application', {
        actorId: 'test-admin',
        actorRole: 'SUPER_ADMIN',
        action: 'INFRA_INTEGRATION_TEST',
        targetType: 'SYSTEM',
        targetId: 'infra-audit',
        correlationId: 'corr-audit-1',
        traceId: 'trace-audit-1',
      });
    });

    const inserted = await appPool.query<{ id: string }>(
      `SELECT id FROM application.audit_logs WHERE action = 'INFRA_INTEGRATION_TEST' ORDER BY id DESC LIMIT 1`,
    );
    const logId = inserted.rows[0]!.id;

    await expect(
      appPool.query(`UPDATE application.audit_logs SET action = 'TAMPERED' WHERE id = $1`, [logId]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      migrationPool.query(`UPDATE application.audit_logs SET action = 'TAMPERED' WHERE id = $1`, [
        logId,
      ]),
    ).rejects.toThrow(/append-only/i);

    await expect(
      appPool.query(`DELETE FROM application.audit_logs WHERE id = $1`, [logId]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      migrationPool.query(`DELETE FROM application.audit_logs WHERE id = $1`, [logId]),
    ).rejects.toThrow(/append-only/i);
  });

  it('delivers Transactional Outbox events via RabbitMQ and deduplicates duplicate deliveries idempotently', async () => {
    const logger = createLogger('infra-integration-test', 'silent');
    const metrics = createServiceMetrics('infra-integration-test');
    const queueName = `test.infra.exam.${crypto.randomUUID().slice(0, 8)}.q`;

    const receivedIds: string[] = [];
    const consumer = new IdempotentConsumer({
      pool: examPool,
      schema: 'examination',
      serviceName: 'examination-test',
      consumerGroup: 'infra-test-group',
      queueName,
      routingKeys: ['application.submitted'],
      retryDelaysMs: [1_000],
      rmq,
      logger,
      metrics,
      handler: async (envMsg) => {
        receivedIds.push(envMsg.eventId);
      },
    });

    await consumer.start();

    const eventId = crypto.randomUUID();
    const envelope: EventEnvelope = {
      eventId,
      eventType: 'application.submitted',
      schemaVersion: 1,
      occurredAt: new Date().toISOString(),
      producer: 'application-service',
      correlationId: `corr-${eventId}`,
      traceId: `trace-${eventId}`,
      idempotencyKey: `app:${eventId}`,
      payload: { applicationId: eventId },
    };

    await withTransaction(appPool, async (client) => {
      await enqueueOutboxEvent(client, 'application', {
        aggregateType: 'Application',
        aggregateId: eventId,
        envelope,
      });
    });

    const relay = new OutboxRelay(appPool, 'application', rmq, logger, metrics);
    const flushRes = await relay.flushOnce(10);
    expect(flushRes.published).toBeGreaterThanOrEqual(1);
    expect(flushRes.failed).toBe(0);

    // Wait briefly for first delivery
    await new Promise((r) => setTimeout(r, 400));
    expect(receivedIds.filter((id) => id === eventId)).toHaveLength(1);

    // Simulate at-least-once broker redelivery of the identical eventId
    await rmq.publish(envelope);
    await new Promise((r) => setTimeout(r, 400));

    expect(receivedIds.filter((id) => id === eventId)).toHaveLength(1);

    const outboxRow = await appPool.query<{ status: string }>(
      `SELECT status FROM application.outbox_events WHERE id = $1`,
      [eventId],
    );
    expect(outboxRow.rows[0]?.status).toBe('PUBLISHED');

    await consumer.stop();
    const ch = await rmq.getChannel();
    await ch.deleteQueue(queueName);
    await ch.deleteQueue(`${queueName}.dlq`);
    await ch.deleteQueue(`${queueName}.retry.1000ms`);
  });

  it('stores and reads objects in MinIO buckets and passes API Gateway /readyz', async () => {
    const objectKey = `infra-smoke/${crypto.randomUUID()}.txt`;
    await s3.send(
      new PutObjectCommand({
        Bucket: env.MINIO_BUCKET_DOCS,
        Key: objectKey,
        Body: Buffer.from('pariksha-hub-infra-ok', 'utf8'),
        ContentType: 'text/plain',
      }),
    );

    const getRes = await s3.send(
      new GetObjectCommand({
        Bucket: env.MINIO_BUCKET_DOCS,
        Key: objectKey,
      }),
    );
    const bodyText = await getRes.Body?.transformToString('utf8');
    expect(bodyText).toBe('pariksha-hub-infra-ok');

    await s3.send(
      new DeleteObjectCommand({
        Bucket: env.MINIO_BUCKET_DOCS,
        Key: objectKey,
      }),
    );

    const clock = new SystemClock();
    const jwtService = await JwtService.create(
      {
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS,
        allowEphemeralDevKey: true,
      },
      clock,
    );

    const app = createGatewayApp({
      clock,
      scaleProfile: env.SCALE_PROFILE,
      corsOrigin: env.CORS_ORIGIN,
      enableDevAuth: true,
      nodeEnv: 'test',
      rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
      rateLimitMaxRequests: env.RATE_LIMIT_MAX_REQUESTS,
      jwtService,
      probes: createReadinessProbes({
        pgPool: healthPool,
        redis,
        rmq,
        s3,
        requiredBuckets: [env.MINIO_BUCKET_DOCS, env.MINIO_BUCKET_CARDS, env.MINIO_BUCKET_SHEETS],
      }),
      redis,
      logger: createLogger('gateway-int-test', 'silent'),
      metrics: createServiceMetrics('gateway-int-test'),
    });

    const readyRes = await request(app).get('/readyz');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.ready).toBe(true);
    expect(readyRes.body.dependencies.postgres.ok).toBe(true);
    expect(readyRes.body.dependencies.redis.ok).toBe(true);
    expect(readyRes.body.dependencies.rabbitmq.ok).toBe(true);
    expect(readyRes.body.dependencies.minio.ok).toBe(true);
  });
});
