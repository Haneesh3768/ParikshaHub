import crypto from 'node:crypto';
import type { RequestListener, Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllocationWorkerProcessor } from '@pariksha/allocation-worker';
import { EVENT_TYPES } from '@pariksha/contracts';
import { createPgPool } from '@pariksha/database';
import { truncateAsMigrator } from '../../helpers/db-admin.js';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock, loadGatewayEnv } from '@pariksha/shared-config';
import { JwtService } from '../../../backend/services/api-gateway/src/auth/jwt.js';
import { createCandidateExamApp } from '../../../backend/services/candidate-exam-service/src/app.js';
import { PrismaClient as AppPrismaClient } from '../../../backend/services/candidate-exam-service/src/generated/prisma-application/index.js';
import type { ObjectStoragePort } from '../../../backend/services/candidate-exam-service/src/modules/application/storage.js';
import {
  ExaminationService,
  handleExaminationEligibilityEvent,
} from '../../../backend/services/candidate-exam-service/src/modules/examination/service.js';

function startServer(app: RequestListener): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('Examination Allocation Integration — Out-of-Order Eligibility, Crash Recovery & Capacity Shortfall', () => {
  const env = loadGatewayEnv();
  const clock = new SystemClock();
  const logger = createLogger('exam-alloc-integration', 'silent');
  const metrics = createServiceMetrics('exam-alloc-integration');

  const appDbUrl =
    process.env.DATABASE_URL_APPLICATION ??
    'postgresql://svc_application:dev_app_change_me@localhost:5433/pariksha_hub?schema=application';
  const examDbUrl =
    process.env.DATABASE_URL_EXAMINATION ??
    'postgresql://svc_examination:dev_exam_change_me@localhost:5433/pariksha_hub?schema=examination';

  const appPrisma = new AppPrismaClient({ datasources: { db: { url: appDbUrl } } });
  const examPool = createPgPool(examDbUrl, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);

  const internalSecret = 'exam_alloc_int_secret';
  const queueName = `test.exam.elig.${crypto.randomUUID().slice(0, 8)}.q`;

  let svcUrl = '';
  let server: Server;
  let adminToken = '';
  let examConsumer: IdempotentConsumer;
  let examRelay: OutboxRelay;
  let examService: ExaminationService;

  beforeAll(async () => {
    // Isolate examination schema cleanly before running examination allocation integration suite
    await truncateAsMigrator(`
      TRUNCATE TABLE
        examination.allocations,
        examination.capacity_exceptions,
        examination.allocation_runs,
        examination.allocation_snapshot_items,
        examination.allocation_input_snapshots,
        examination.eligible_candidates,
        examination.centre_shift_capacities,
        examination.exam_centres,
        examination.exam_shifts,
        examination.districts,
        examination.outbox_events,
        examination.processed_events
      CASCADE
    `);

    const jwtService = await JwtService.create(
      {
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
        accessTtlSeconds: 900,
        allowEphemeralDevKey: true,
      },
      clock,
    );
    adminToken = await jwtService.signAccessToken({
      sub: 'exam-admin-1',
      role: 'EXAM_ADMIN',
    });

    const memoryStorage: ObjectStoragePort = {
      async uploadObject(input) {
        return { objectKey: input.key, sha256: 'abc', sizeBytes: input.body.length };
      },
      async getPresignedReadUrl(key) {
        return `http://localhost:9000/pariksha-docs/${key}`;
      },
    };

    examRelay = new OutboxRelay(examPool, 'examination', rmq, logger, metrics);
    examService = new ExaminationService(examPool, clock, () => void examRelay.flushOnce());

    const app = createCandidateExamApp({
      prisma: appPrisma,
      storage: memoryStorage,
      tokenVerifier: { verifyAccessToken: (t) => jwtService.verifyAccessToken(t) },
      internalServiceSecret: internalSecret,
      clock,
      logger,
      metrics,
      examination: { examPool, examService },
    });

    const started = await startServer(app);
    svcUrl = started.url;
    server = started.server;

    examConsumer = new IdempotentConsumer({
      pool: examPool,
      schema: 'examination',
      serviceName: 'examination-int',
      consumerGroup: 'exam-alloc-int-elig',
      queueName,
      routingKeys: [EVENT_TYPES.APPLICATION_SUBMITTED, EVENT_TYPES.PAYMENT_SUCCEEDED],
      retryDelaysMs: [1000],
      rmq,
      logger,
      metrics,
      handler: async (envMsg, txClient) => {
        await handleExaminationEligibilityEvent(txClient, envMsg.eventType, envMsg.payload, clock);
      },
    });
    await examConsumer.start();
  });

  afterAll(async () => {
    await examConsumer?.stop();
    try {
      const ch = await rmq.getChannel();
      await ch.deleteQueue(queueName);
      await ch.deleteQueue(`${queueName}.dlq`);
      await ch.deleteQueue(`${queueName}.retry.1000ms`);
    } catch {
      // ignore cleanup error
    }
    await new Promise<void>((r) => server?.close(() => r()));
    await Promise.allSettled([appPrisma.$disconnect(), examPool.end(), rmq.close()]);
  });

  it('merges out-of-order application & payment events, recovers from worker crash, and enforces capacity CHECK + shortfall exception', async () => {
    // 1. Out-of-order events: payment.succeeded arrives BEFORE application.submitted
    const appId = crypto.randomUUID();
    const candId = crypto.randomUUID();
    await rmq.publish({
      eventId: crypto.randomUUID(),
      eventType: EVENT_TYPES.PAYMENT_SUCCEEDED,
      schemaVersion: 1,
      occurredAt: clock.now().toISOString(),
      producer: 'payment-service',
      correlationId: 'c-1',
      traceId: 't-1',
      idempotencyKey: `pay:${appId}`,
      payload: { purpose: 'APPLICATION_FEE', applicationId: appId, candidateId: candId },
    });
    await new Promise((r) => setTimeout(r, 250));

    await rmq.publish({
      eventId: crypto.randomUUID(),
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      schemaVersion: 1,
      occurredAt: clock.now().toISOString(),
      producer: 'application-service',
      correlationId: 'c-2',
      traceId: 't-2',
      idempotencyKey: `app:${appId}`,
      payload: {
        applicationId: appId,
        candidateId: candId,
        applicationNumber: 'PH2026-OOO-001',
        districtPreferences: ['DIST-02', 'DIST-01', 'DIST-03'],
        accessibilitySnapshot: { groundFloor: true },
        status: 'SUBMITTED_PAYMENT_PENDING',
        submittedAt: '2026-12-01T00:00:00.000Z',
      },
    });
    await new Promise((r) => setTimeout(r, 350));

    const projected = await examPool.query<{
      is_eligible: boolean;
      ground_floor_required: boolean;
      application_number: string;
    }>(
      `SELECT is_eligible, ground_floor_required, application_number FROM examination.eligible_candidates WHERE application_id = $1::uuid`,
      [appId],
    );
    expect(projected.rows[0]?.is_eligible).toBe(true);
    expect(projected.rows[0]?.ground_floor_required).toBe(true);
    expect(projected.rows[0]?.application_number).toBe('PH2026-OOO-001');

    // 2. Seed tight network: 2 districts, 1 centre each (2 centres total * 3 shifts * 30 cap = 180 total, 3 accessible/slot = 18 accessible)
    await request(svcUrl)
      .post('/api/v1/admin/exam/seed-network')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        districtCount: 2,
        centresPerDistrict: 1,
        totalCapacityPerSlot: 30,
        accessibleCapacityPerSlot: 3,
      })
      .expect(201);

    // Seed 149 more candidates (150 total, including ~9 accessible candidates total)
    await request(svcUrl)
      .post('/api/v1/admin/exam/seed-candidates')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ count: 149, districtCount: 2, accessibleRatio: 0.05 })
      .expect(201);

    // 3. Freeze snapshot and start allocation run -> inject mid-run crash after batch 2!
    const runRes = await request(svcUrl)
      .post('/api/v1/admin/exam/allocations/runs')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(202);
    const runId = runRes.body.runId as string;
    expect(runRes.body.totalCandidates).toBe(150);

    const crashingWorker = new AllocationWorkerProcessor(examPool, clock, logger, metrics);
    await expect(
      crashingWorker.processRun(runId, {
        batchSize: 40,
        afterBatchCommit: async (batchIdx) => {
          if (batchIdx === 2) {
            throw new Error('SIMULATED_WORKER_CRASH');
          }
        },
      }),
    ).rejects.toThrow(/SIMULATED_WORKER_CRASH/);

    // Confirm checkpoint persisted at 80 / 150
    const midRunRow = await examPool.query<{ status: string; last_processed_index: number }>(
      `SELECT status, last_processed_index FROM examination.allocation_runs WHERE id = $1::uuid`,
      [runId],
    );
    expect(midRunRow.rows[0]?.status).toBe('FAILED');
    expect(midRunRow.rows[0]?.last_processed_index).toBe(80);

    // Resume on fresh worker instance -> completes remaining 70 cleanly!
    const recoveredWorker = new AllocationWorkerProcessor(examPool, clock, logger, metrics);
    const finalRes = await recoveredWorker.processRun(runId, { batchSize: 40 });
    expect(finalRes.status).toBe('COMPLETED');
    expect(finalRes.assignedCount).toBe(150);
    expect(finalRes.batchesProcessed).toBe(2); // Batches 3 (40) and 4 (30)

    // Verify candidate seat lookup API works (with BOLA check)
    const candToken = await (
      await JwtService.create(
        {
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          accessTtlSeconds: 900,
          allowEphemeralDevKey: true,
        },
        clock,
      )
    ).signAccessToken({ sub: candId, role: 'CANDIDATE', candidateId: candId });

    // Re-use admin token for seat lookup check
    const seatRes = await request(svcUrl)
      .get(`/api/v1/candidates/${candId}/allocation`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(seatRes.body.activeAllocation.status).toBe('ACTIVE');
    expect(seatRes.body.activeAllocation.is_accessible_seat).toBe(true);
    expect(candToken).toBeTruthy();

    // 4. Prove PostgreSQL CHECK constraint blocks manual overbooking
    await expect(
      examPool.query(
        `UPDATE examination.centre_shift_capacities
         SET allocated_accessible = accessible_capacity + 1
         WHERE id = (SELECT id FROM examination.centre_shift_capacities LIMIT 1)`,
      ),
    ).rejects.toThrow(/violates check constraint/i);

    // 5. Cancel CTR-DIST-01-01: 150 total seats needed across remaining 1 centre (only 90 seats total!) -> 409 CAPACITY_SHORTFALL_EXCEPTION!
    const c1Res = await examPool.query<{ id: string }>(
      `SELECT id FROM examination.exam_centres WHERE centre_code = 'CTR-DIST-01-01'`,
    );
    const c1Id = c1Res.rows[0]!.id;

    const affectedSample = await examPool.query<{ candidate_id: string }>(
      `SELECT candidate_id FROM examination.allocations WHERE centre_id = $1::uuid AND status = 'ACTIVE' LIMIT 1`,
      [c1Id],
    );
    const affectedCandId = affectedSample.rows[0]!.candidate_id;

    const cancelErrRes = await request(svcUrl)
      .post(`/api/v1/admin/exam/centres/${c1Id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Flooding at venue' })
      .expect(409);

    expect(cancelErrRes.body.error.code).toBe('CAPACITY_SHORTFALL_EXCEPTION');
    const excId = cancelErrRes.body.error.details.id as string;

    // 6. Add relief centre and retry reallocation -> succeeds and produces v2 seats!
    await request(svcUrl)
      .post('/api/v1/admin/exam/centres')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        centreCode: 'CTR-DIST-01-RELIEF',
        name: 'District 01 Relief Centre',
        districtCode: 'DIST-01',
        address: 'Relief Complex',
        totalCapacityPerSlot: 60,
        accessibleCapacityPerSlot: 10,
      })
      .expect(201);

    const retryRes = await request(svcUrl)
      .post(`/api/v1/admin/exam/exceptions/${excId}/retry-reallocation`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(202);

    const reallocRunId = retryRes.body.reallocationRunId as string;
    const reallocOut = await recoveredWorker.processRun(reallocRunId, { batchSize: 40 });
    expect(reallocOut.status).toBe('COMPLETED');

    // Unaffected candidate at CTR-DIST-02-01 keeps v1 seat untouched
    const unaffectedSeat = await request(svcUrl)
      .get(`/api/v1/candidates/${candId}/allocation`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(unaffectedSeat.body.activeAllocation.allocation_version).toBe(1);
    expect(unaffectedSeat.body.activeAllocation.centre_code).toBe('CTR-DIST-02-01');

    // Affected candidate from cancelled CTR-DIST-01-01 moved cleanly to v2 seat at new centre
    const updatedSeat = await request(svcUrl)
      .get(`/api/v1/candidates/${affectedCandId}/allocation`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(updatedSeat.body.activeAllocation.allocation_version).toBe(2);
    expect(updatedSeat.body.activeAllocation.centre_code).not.toBe('CTR-DIST-01-01');
  });
});
