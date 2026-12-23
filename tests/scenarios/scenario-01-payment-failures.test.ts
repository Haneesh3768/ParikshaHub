import crypto from 'node:crypto';
import type { RequestListener, Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_TYPES } from '@pariksha/contracts';
import { createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock, loadGatewayEnv } from '@pariksha/shared-config';
import { JwtService } from '../../backend/services/api-gateway/src/auth/jwt.js';
import { createCandidateExamApp } from '../../backend/services/candidate-exam-service/src/app.js';
import { PrismaClient as AppPrismaClient } from '../../backend/services/candidate-exam-service/src/generated/prisma-application/index.js';
import { handlePaymentSucceededEvent } from '../../backend/services/candidate-exam-service/src/modules/application/router.js';
import type { ObjectStoragePort } from '../../backend/services/candidate-exam-service/src/modules/application/storage.js';
import { createPaymentApp } from '../../backend/services/payment-service/src/app.js';
import { PrismaClient as PayPrismaClient } from '../../backend/services/payment-service/src/generated/prisma/index.js';
import { PaymentProcessor } from '../../backend/services/payment-service/src/payment-processor.js';
import {
  HttpApplicationQueryClient,
  HttpPaymentGatewayClient,
} from '../../backend/services/payment-service/src/ports.js';
import { createPaymentGatewaySimApp } from '../../backend/simulators/payment-gateway/src/app.js';

function startServer(app: RequestListener): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Invalid address');
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/**
 * Repeatable Scenario 1 Runner:
 * "Payment gateway times out and subsequently sends duplicate success callbacks,
 *  including a delayed callback (plus an out-of-order late failure callback)."
 */
describe('Scenario 1 — Payment Gateway Timeout, Duplicate Callbacks & Delayed Callback', () => {
  const env = loadGatewayEnv();
  const clock = new SystemClock();
  const logger = createLogger('scenario-01', 'silent');
  const metrics = createServiceMetrics('scenario-01');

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
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);

  const webhookSecret = 'scenario1_webhook_secret';
  const internalSecret = 'scenario1_internal_secret';
  const queueName = `scenario1.app.pay.${crypto.randomUUID().slice(0, 8)}.q`;

  const servers: Server[] = [];
  let jwtService: JwtService;
  let candExamUrl = '';
  let payUrl = '';
  let simUrl = '';
  let payRelay: OutboxRelay;
  let appPayConsumer: IdempotentConsumer;

  beforeAll(async () => {
    jwtService = await JwtService.create(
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

    const memoryStorage: ObjectStoragePort = {
      async uploadObject(input) {
        return { objectKey: input.key, sha256: 'abc', sizeBytes: input.body.length };
      },
      async getPresignedReadUrl(key) {
        return `http://localhost:9000/pariksha-docs/${key}`;
      },
    };

    const appSvc = createCandidateExamApp({
      prisma: appPrisma,
      storage: memoryStorage,
      tokenVerifier,
      internalServiceSecret: internalSecret,
      clock,
      logger,
      metrics,
    });
    const startedApp = await startServer(appSvc);
    candExamUrl = startedApp.url;
    servers.push(startedApp.server);

    payRelay = new OutboxRelay(payPool, 'payment', rmq, logger, metrics);
    let simBaseUrl = '';
    const gwClient = new HttpPaymentGatewayClient('', 2000);
    Object.defineProperty(gwClient, 'baseUrl', { get: () => simBaseUrl });
    let payCallbackUrl = '';
    const processor = new PaymentProcessor(
      payPrisma,
      gwClient,
      new HttpApplicationQueryClient(candExamUrl, internalSecret),
      '',
      clock,
      () => void payRelay.flushOnce(),
    );
    Object.defineProperty(processor, 'callbackUrl', { get: () => payCallbackUrl });

    const paySvc = createPaymentApp({
      prisma: payPrisma,
      processor,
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

    appPayConsumer = new IdempotentConsumer({
      pool: appPool,
      schema: 'application',
      serviceName: 'candidate-exam-s1',
      consumerGroup: 'scenario1-consumer',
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
      // ignore
    }
    for (const srv of servers) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    await Promise.allSettled([
      appPrisma.$disconnect(),
      payPrisma.$disconnect(),
      appPool.end(),
      payPool.end(),
      rmq.close(),
    ]);
  });

  it('proves zero double charges and exact-once confirmation under timeout + duplicate + delayed + late-fail callbacks', async () => {
    // 1. Seed candidate, profile, photo & submitted application
    const suffix = crypto.randomUUID().slice(0, 8);
    const reg = await request(candExamUrl)
      .post('/internal/auth/register')
      .set('x-internal-service-secret', internalSecret)
      .send({
        email: `s1-${suffix}@example.com`,
        phone: `7${Math.floor(100000000 + Math.random() * 899999999)}`,
        password: 'Password123!',
      })
      .expect(201);

    const candidateId = reg.body.id as string;
    const token = await jwtService.signAccessToken({
      sub: candidateId,
      role: 'CANDIDATE',
      candidateId,
    });

    await request(candExamUrl)
      .put(`/api/v1/candidates/${candidateId}/profile`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        fullName: 'Scenario One Candidate',
        dob: '1997-01-15',
        gender: 'MALE',
        category: 'OBC',
        isPwd: false,
      })
      .expect(200);

    const validTinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    await request(candExamUrl)
      .post(`/api/v1/candidates/${candidateId}/photo`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', validTinyPng, {
        filename: 's1.png',
        contentType: 'image/png',
      })
      .expect(200);

    const appRes = await request(candExamUrl)
      .post(`/api/v1/candidates/${candidateId}/applications`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        districtPreferences: ['DIST-01', 'DIST-02', 'DIST-03'],
        departmentPreferences: ['DEPT-01'],
      })
      .expect(201);
    const applicationId = appRes.body.application.id as string;

    // 2. Configure Gateway Simulator with FULL Scenario 1 fault profile
    await request(simUrl)
      .put('/admin/failures')
      .send({
        simulateOrderTimeout: true,
        orderTimeoutResponseDelayMs: 60,
        forceOutcome: 'SUCCEEDED',
        callbackDelayMs: 100,
        duplicateCallbackCount: 2, // sends 2 identical primaryTxId callbacks
        sendDistinctTxDuplicate: true, // plus 1 duplicate with distinct gatewayTxId
        delayedCallbackMs: 500, // plus 1 delayed callback 500ms later
        sendLateReversedFailure: true, // plus late FAILED callback after SUCCEEDED
      })
      .expect(200);

    // 3. Initiate Payment -> Expect HTTP 202 PENDING_GATEWAY (due to simulated 504 timeout)
    const initRes = await request(payUrl)
      .post('/api/v1/payments/initiate')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s1-pay-${applicationId}`)
      .send({ applicationId })
      .expect(202);

    const intentId = initRes.body.paymentIntent.id as string;
    expect(initRes.body.paymentIntent.status).toBe('PENDING_GATEWAY');

    // Candidate retries initiation while PENDING_GATEWAY -> Must return existing intent (zero duplicate charge!)
    const retryInitRes = await request(payUrl)
      .post('/api/v1/payments/initiate')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `s1-pay-retry-${applicationId}`)
      .send({ applicationId })
      .expect(200);

    expect(retryInitRes.body.paymentIntent.id).toBe(intentId);
    expect(retryInitRes.body.idempotentReplay).toBe(true);

    // 4. Wait deterministically for all 5 simulator callbacks (rapid dupes + 500ms delayed + late reversed failure)
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const ordersRes = await request(simUrl).get('/admin/orders').expect(200);
      const ord = ordersRes.body.orders.find(
        (o: { merchantOrderId: string }) => o.merchantOrderId === intentId,
      );
      if (ord && ord.callbacksDispatched.length >= 5) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await payRelay.flushOnce();
    await new Promise((r) => setTimeout(r, 400));

    // 5. Verify ALL Scenario 1 invariants
    const intents = await payPrisma.paymentIntent.findMany({
      where: { applicationId },
      include: { transactions: { orderBy: { receivedAt: 'asc' } } },
    });
    expect(intents).toHaveLength(1);
    const intent = intents[0]!;
    expect(intent.status).toBe('SUCCEEDED');

    const txEvents = intent.transactions.map((t) => t.eventType);
    expect(txEvents).toContain('INITIATE_TIMEOUT');
    expect(txEvents.filter((e) => e === 'WEBHOOK_SUCCESS')).toHaveLength(1);
    expect(txEvents).toContain('DUPLICATE_CALLBACK_IGNORED');
    expect(txEvents).toContain('WEBHOOK_IGNORED_ALREADY_SUCCEEDED');

    // Outbox emitted EXACTLY ONE payment.succeeded event for this intent
    const outboxEvents = await payPrisma.outboxEvent.findMany({
      where: { aggregateId: intentId, eventType: EVENT_TYPES.PAYMENT_SUCCEEDED },
    });
    expect(outboxEvents).toHaveLength(1);
    expect(outboxEvents[0]!.status).toBe('PUBLISHED');

    // Application transitioned to PAYMENT_CONFIRMED exactly once
    const updatedApp = await appPrisma.application.findUnique({ where: { id: applicationId } });
    expect(updatedApp?.status).toBe('PAYMENT_CONFIRMED');
    expect(updatedApp?.paymentIntentId).toBe(intentId);

    // Active reconciliation afterward is an idempotent no-op
    const reconcileRes = await request(payUrl)
      .post(`/api/v1/payments/${intentId}/reconcile`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(reconcileRes.body.outcomeState).toBe('ALREADY_SUCCEEDED_IDEMPOTENT');

    // Simulator recorded all 5 callbacks (2 primary + 1 distinct dupe + 1 delayed + 1 late fail)
    const simOrders = await request(simUrl).get('/admin/orders').expect(200);
    const simOrder = simOrders.body.orders.find(
      (o: { merchantOrderId: string }) => o.merchantOrderId === intentId,
    );
    expect(simOrder.callbacksDispatched.length).toBe(5);
  });
});
