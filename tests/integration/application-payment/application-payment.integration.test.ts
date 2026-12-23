import crypto from 'node:crypto';
import type { RequestListener, Server } from 'node:http';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_TYPES } from '@pariksha/contracts';
import { createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock, loadGatewayEnv } from '@pariksha/shared-config';
import { createGatewayApp } from '../../../backend/services/api-gateway/src/app.js';
import { JwtService } from '../../../backend/services/api-gateway/src/auth/jwt.js';
import {
  createMinioClient,
  createReadinessProbes,
} from '../../../backend/services/api-gateway/src/infra/probes.js';
import { createCandidateExamApp } from '../../../backend/services/candidate-exam-service/src/app.js';
import { PrismaClient as AppPrismaClient } from '../../../backend/services/candidate-exam-service/src/generated/prisma-application/index.js';
import { handlePaymentSucceededEvent } from '../../../backend/services/candidate-exam-service/src/modules/application/router.js';
import { MinioObjectStorage } from '../../../backend/services/candidate-exam-service/src/modules/application/storage.js';
import { createPaymentApp } from '../../../backend/services/payment-service/src/app.js';
import { PrismaClient as PayPrismaClient } from '../../../backend/services/payment-service/src/generated/prisma/index.js';
import { PaymentProcessor } from '../../../backend/services/payment-service/src/payment-processor.js';
import {
  HttpApplicationQueryClient,
  HttpPaymentGatewayClient,
} from '../../../backend/services/payment-service/src/ports.js';
import { createPaymentGatewaySimApp } from '../../../backend/simulators/payment-gateway/src/app.js';

function startServer(app: RequestListener): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Unexpected server address');
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('Application & Payment Integration — Candidate Lifecycle, BOLA Isolation, Concurrent Payments & Refunds', () => {
  const env = loadGatewayEnv();
  const clock = new SystemClock();
  const logger = createLogger('app-payment-integration', 'silent');
  const metrics = createServiceMetrics('app-payment-integration');

  const appDbUrl =
    process.env.DATABASE_URL_APPLICATION ??
    'postgresql://svc_application:dev_app_change_me@localhost:5433/pariksha_hub?schema=application';
  const payDbUrl =
    process.env.DATABASE_URL_PAYMENT ??
    'postgresql://svc_payment:dev_pay_change_me@localhost:5433/pariksha_hub?schema=payment';

  const appPrisma = new AppPrismaClient({ datasources: { db: { url: appDbUrl } } });
  const payPrisma = new PayPrismaClient({ datasources: { db: { url: payDbUrl } } });
  const appPool = createPgPool(appDbUrl, 5);
  const payPool = createPgPool(payDbUrl, 5);
  const healthPool = createPgPool(env.DATABASE_URL_HEALTH, 2);
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true });
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const s3 = createMinioClient({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
  });

  const webhookSecret = 'app_pay_int_webhook_secret';
  const internalSecret = 'app_pay_int_internal_secret';
  const queueName = `test.app.pay.${crypto.randomUUID().slice(0, 8)}.q`;

  let gwUrl = '';
  let candExamUrl = '';
  let payUrl = '';
  let simUrl = '';
  const servers: Server[] = [];
  let payRelay: OutboxRelay;
  let appRelay: OutboxRelay;
  let appPayConsumer: IdempotentConsumer;
  let paymentProcessor: PaymentProcessor;

  beforeAll(async () => {
    const jwtService = await JwtService.create(
      {
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        accessTtlSeconds: 900,
        allowEphemeralDevKey: true,
      },
      clock,
    );

    const tokenVerifier = {
      verifyAccessToken: (token: string) => jwtService.verifyAccessToken(token),
    };

    const storage = new MinioObjectStorage({
      endpoint: env.MINIO_ENDPOINT,
      region: env.MINIO_REGION,
      accessKeyId: env.MINIO_ROOT_USER,
      secretAccessKey: env.MINIO_ROOT_PASSWORD,
      bucket: env.MINIO_BUCKET_DOCS,
    });

    appRelay = new OutboxRelay(appPool, 'application', rmq, logger, metrics);
    payRelay = new OutboxRelay(payPool, 'payment', rmq, logger, metrics);

    const appSvc = createCandidateExamApp({
      prisma: appPrisma,
      storage,
      tokenVerifier,
      internalServiceSecret: internalSecret,
      clock,
      logger,
      metrics,
      onOutboxQueued: () => void appRelay.flushOnce(),
    });
    const startedAppSvc = await startServer(appSvc);
    candExamUrl = startedAppSvc.url;
    servers.push(startedAppSvc.server);

    // Start payment server first so simulator's SSRF origin allowlist pins its exact callback URL
    let simBaseUrl = '';
    const gwClient = new HttpPaymentGatewayClient('', 2000);
    Object.defineProperty(gwClient, 'baseUrl', {
      get: () => simBaseUrl,
    });
    const appQuery = new HttpApplicationQueryClient(candExamUrl, internalSecret);
    let payCallbackUrl = '';

    paymentProcessor = new PaymentProcessor(
      payPrisma,
      gwClient,
      appQuery,
      '', // updated right below before requests execute
      clock,
      () => void payRelay.flushOnce(),
    );
    Object.defineProperty(paymentProcessor, 'callbackUrl', {
      get: () => payCallbackUrl,
    });

    const paySvc = createPaymentApp({
      prisma: payPrisma,
      processor: paymentProcessor,
      tokenVerifier,
      webhookSecret,
      clock,
      logger,
      metrics,
    });
    const startedPay = await startServer(paySvc);
    payUrl = startedPay.url;
    payCallbackUrl = `${payUrl}/api/v1/payments/webhooks/gateway`;
    servers.push(startedPay.server);

    const simCtrl = createPaymentGatewaySimApp({
      webhookSecret,
      defaultCallbackUrl: payCallbackUrl,
      clock,
      logger,
    });
    const startedSim = await startServer(simCtrl.app);
    simUrl = startedSim.url;
    simBaseUrl = simUrl;
    servers.push(startedSim.server);

    const gatewayApp = createGatewayApp({
      clock,
      scaleProfile: 'SMOKE',
      corsOrigin: 'http://localhost:5173',
      enableDevAuth: true,
      nodeEnv: 'test',
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 500,
      jwtService,
      probes: createReadinessProbes({
        pgPool: healthPool,
        redis,
        rmq,
        s3,
        requiredBuckets: [env.MINIO_BUCKET_DOCS],
      }),
      redis,
      logger,
      metrics,
      serviceUrls: {
        candidateExam: candExamUrl,
        payment: payUrl,
        paymentGatewaySim: simUrl,
        internalServiceSecret: internalSecret,
      },
    });
    const startedGw = await startServer(gatewayApp);
    gwUrl = startedGw.url;
    servers.push(startedGw.server);

    appPayConsumer = new IdempotentConsumer({
      pool: appPool,
      schema: 'application',
      serviceName: 'candidate-exam-int',
      consumerGroup: 'app-pay-int-consumer',
      queueName,
      routingKeys: [EVENT_TYPES.PAYMENT_SUCCEEDED],
      retryDelaysMs: [1000],
      rmq,
      logger,
      metrics,
      handler: async (envMsg, txClient) => {
        await handlePaymentSucceededEvent(
          txClient,
          envMsg.payload,
          { correlationId: envMsg.correlationId, traceId: envMsg.traceId },
          clock,
        );
      },
    });
    await appPayConsumer.start();
  });

  afterAll(async () => {
    await appPayConsumer?.stop();
    try {
      const ch = await rmq.getChannel();
      await ch.deleteQueue(queueName);
      await ch.deleteQueue(`${queueName}.dlq`);
      await ch.deleteQueue(`${queueName}.retry.1000ms`);
    } catch {
      // ignore cleanup error
    }
    for (const srv of servers) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    await Promise.allSettled([
      appPrisma.$disconnect(),
      payPrisma.$disconnect(),
      appPool.end(),
      payPool.end(),
      healthPool.end(),
      redis.quit(),
      rmq.close(),
    ]);
  });

  it('completes candidate lifecycle via Gateway, blocks cross-candidate access, handles PwD waiver, and prevents concurrent double charges', async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const emailA = `candA-${suffix}@example.com`;
    const phoneA = `9${Math.floor(100000000 + Math.random() * 899999999)}`;

    // 1. Register Candidate A + B
    const regA = await request(gwUrl)
      .post('/api/v1/auth/register')
      .send({ email: emailA, phone: phoneA, password: 'Password123!' })
      .expect(201);
    const tokenA = regA.body.accessToken as string;
    const candAId = regA.body.claims.candidateId as string;

    const regB = await request(gwUrl)
      .post('/api/v1/auth/register')
      .send({
        email: `candB-${suffix}@example.com`,
        phone: `8${Math.floor(100000000 + Math.random() * 899999999)}`,
        password: 'Password123!',
      })
      .expect(201);
    const tokenB = regB.body.accessToken as string;
    const candBId = regB.body.claims.candidateId as string;

    // Login check
    await request(gwUrl)
      .post('/api/v1/auth/login')
      .send({ email: emailA, password: 'Password123!' })
      .expect(200);

    // 2. Save profile & upload photo + document to MinIO
    await request(gwUrl)
      .put(`/api/v1/candidates/${candAId}/profile`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        fullName: 'Aarav Integration',
        dob: '1998-04-10',
        gender: 'MALE',
        category: 'GEN',
        isPwd: false,
        accessibilityNeeds: { groundFloor: false, scribeExtraTime: false },
      })
      .expect(200);

    const validTinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const photoRes = await request(gwUrl)
      .post(`/api/v1/candidates/${candAId}/photo`)
      .set('Authorization', `Bearer ${tokenA}`)
      .attach('file', validTinyPng, {
        filename: 'photo.png',
        contentType: 'image/png',
      })
      .expect(200);

    expect(photoRes.body.photoVersion).toBe(1);
    expect(photoRes.body.photoUrl).toContain('pariksha-docs');

    await request(gwUrl)
      .post(`/api/v1/candidates/${candAId}/documents`)
      .set('Authorization', `Bearer ${tokenA}`)
      .field('docType', 'ID_PROOF')
      .attach('file', Buffer.from('%PDF-1.4 fake-id-doc', 'utf8'), {
        filename: 'id.pdf',
        contentType: 'application/pdf',
      })
      .expect(200);

    // 3. BOLA Isolation: Candidate B cannot read Candidate A's profile, applications, or payments
    await request(gwUrl)
      .get(`/api/v1/candidates/${candAId}/profile`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);
    await request(gwUrl)
      .get(`/api/v1/candidates/${candAId}/payments`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);

    // 4. Submit Application A (GEN -> ₹500 = 50000 paise)
    const appARes = await request(gwUrl)
      .post(`/api/v1/candidates/${candAId}/applications`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        districtPreferences: ['DIST-01', 'DIST-02', 'DIST-03'],
        departmentPreferences: ['DEPT-01', 'DEPT-02'],
      })
      .expect(201);

    const appAId = appARes.body.application.id as string;
    expect(appARes.body.application.calculatedFeePaise).toBe(50_000);
    expect(appARes.body.application.status).toBe('SUBMITTED_PAYMENT_PENDING');

    // 5. PwD Candidate B waiver -> ₹0 + immediate PAYMENT_CONFIRMED
    await request(gwUrl)
      .put(`/api/v1/candidates/${candBId}/profile`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        fullName: 'Meera PwD',
        dob: '1999-08-20',
        gender: 'FEMALE',
        category: 'GEN',
        isPwd: true,
        accessibilityNeeds: { groundFloor: true, scribeExtraTime: true },
      })
      .expect(200);

    const validTinyJpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
    await request(gwUrl)
      .post(`/api/v1/candidates/${candBId}/photo`)
      .set('Authorization', `Bearer ${tokenB}`)
      .attach('file', validTinyJpeg, {
        filename: 'photo.jpg',
        contentType: 'image/jpeg',
      })
      .expect(200);

    const appBRes = await request(gwUrl)
      .post(`/api/v1/candidates/${candBId}/applications`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        districtPreferences: ['DIST-02', 'DIST-01', 'DIST-04'],
        departmentPreferences: ['DEPT-03'],
      })
      .expect(201);

    expect(appBRes.body.application.calculatedFeePaise).toBe(0);
    expect(appBRes.body.application.feeWaiverApplied).toBe(true);
    expect(appBRes.body.application.status).toBe('PAYMENT_CONFIRMED');

    // 6. Reject forged webhook signature cleanly
    await request(gwUrl)
      .post('/api/v1/payments/webhooks/gateway')
      .set('x-gateway-signature', 'deadbeef')
      .send({
        gatewayOrderId: 'gw_fake',
        merchantOrderId: crypto.randomUUID(),
        gatewayTxId: 'tx_fake',
        amountPaise: 50000,
        outcome: 'SUCCEEDED',
      })
      .expect(401);

    // 7. Concurrent duplicate payment initiation (5 simultaneous requests) -> ONLY ONE intent created!
    const concurrentCalls = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(gwUrl)
          .post('/api/v1/payments/initiate')
          .set('Authorization', `Bearer ${tokenA}`)
          .set('Idempotency-Key', `race-key-${appAId}-${idx}`)
          .send({ applicationId: appAId }),
      ),
    );

    for (const res of concurrentCalls) {
      expect([200, 201, 202]).toContain(res.status);
    }

    const dbIntents = await payPrisma.paymentIntent.findMany({
      where: { applicationId: appAId },
    });
    expect(dbIntents).toHaveLength(1);
    const intentId = dbIntents[0]!.id;

    // Wait for simulator webhook -> Outbox -> RabbitMQ -> Application status confirmation
    await new Promise((r) => setTimeout(r, 800));
    await payRelay.flushOnce();
    await new Promise((r) => setTimeout(r, 500));

    const refreshedApp = await appPrisma.application.findUnique({ where: { id: appAId } });
    expect(refreshedApp?.status).toBe('PAYMENT_CONFIRMED');
    expect(refreshedApp?.paymentIntentId).toBe(intentId);

    // 8. Verify exact-once refund idempotency (objection refund engine check)
    const objId = crypto.randomUUID();
    const [refA, refB] = await Promise.all([
      paymentProcessor.processRefundOnce({
        paymentIntentId: intentId,
        referenceId: objId,
        amountPaise: 5000,
        actorId: 'eval-officer',
        actorRole: 'EVALUATION_OFFICER',
        correlationId: 'corr-ref-1',
        traceId: 'trace-ref-1',
      }),
      paymentProcessor.processRefundOnce({
        paymentIntentId: intentId,
        referenceId: objId,
        amountPaise: 5000,
        actorId: 'eval-officer',
        actorRole: 'EVALUATION_OFFICER',
        correlationId: 'corr-ref-2',
        traceId: 'trace-ref-2',
      }),
    ]);

    expect(refA.refund.id).toBe(refB.refund.id);
    expect(refA.refund.status).toBe('SUCCEEDED');
    expect(refB.refund.status).toBe('SUCCEEDED');
    const refundsInDb = await payPrisma.refund.findMany({ where: { referenceId: objId } });
    expect(refundsInDb).toHaveLength(1);
    expect(refundsInDb[0]!.status).toBe('SUCCEEDED');
  });
});
