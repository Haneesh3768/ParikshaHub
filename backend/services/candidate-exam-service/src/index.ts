import { Redis } from 'ioredis';
import { AdmitCardStorage } from '@pariksha/object-storage';
import { EVENT_TYPES } from '@pariksha/contracts';
import { checkPostgresHealth, createPgPool } from '@pariksha/database';
import { IdempotentConsumer, OutboxRelay, RabbitMqClient } from '@pariksha/event-utils';
import {
  createJwksOrPemVerifier,
  createLogger,
  createServiceMetrics,
} from '@pariksha/observability';
import { createClockFromEnv, loadCandidateExamEnv } from '@pariksha/shared-config';
import { createCandidateExamApp } from './app.js';
import { PrismaClient } from './generated/prisma-application/index.js';
import {
  AdmitCardService,
  handleAdmitCardProjectionEvent,
  type ProjectionSyncRow,
} from './modules/admit-card/service.js';
import { handlePaymentSucceededEvent } from './modules/application/router.js';
import { MinioObjectStorage } from './modules/application/storage.js';
import {
  ExaminationService,
  handleExaminationEligibilityEvent,
} from './modules/examination/service.js';

async function bootstrap(): Promise<void> {
  const env = loadCandidateExamEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('candidate-exam-service', env.LOG_LEVEL);
  const metrics = createServiceMetrics('candidate-exam-service');

  const prisma = new PrismaClient({
    datasources: { db: { url: env.DATABASE_URL_APPLICATION } },
  });
  const appPool = createPgPool(env.DATABASE_URL_APPLICATION, 10);
  const examPool = createPgPool(env.DATABASE_URL_EXAMINATION, 10);
  const cardPool = createPgPool(env.DATABASE_URL_ADMIT_CARD, 10);
  const rmq = new RabbitMqClient(env.RABBITMQ_URL);
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect().catch((err) => {
    logger.warn({ err }, 'Redis optional cache unavailable at candidate-exam startup');
  });

  const storage = new MinioObjectStorage({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
    bucket: env.MINIO_BUCKET_DOCS,
  });

  const cardStorage = new AdmitCardStorage({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
    docsBucket: env.MINIO_BUCKET_DOCS,
    cardsBucket: env.MINIO_BUCKET_CARDS,
  });

  const tokenVerifier = await createJwksOrPemVerifier({
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    publicKeyPem: env.JWT_PUBLIC_KEY_PEM,
    jwksUrl: env.JWKS_URL,
    clock,
  });

  const appOutboxRelay = new OutboxRelay(appPool, 'application', rmq, logger, metrics);
  const examOutboxRelay = new OutboxRelay(examPool, 'examination', rmq, logger, metrics);
  const cardOutboxRelay = new OutboxRelay(cardPool, 'admit_card', rmq, logger, metrics);

  const paymentConsumer = new IdempotentConsumer({
    pool: appPool,
    schema: 'application',
    serviceName: 'candidate-exam-service',
    consumerGroup: 'candidate-exam-application-v1',
    queueName: 'candidate-exam.payment.q',
    routingKeys: [EVENT_TYPES.PAYMENT_SUCCEEDED],
    rmq,
    logger,
    metrics,
    handler: async (envelope, txClient) => {
      await handlePaymentSucceededEvent(
        txClient,
        envelope.payload,
        { correlationId: envelope.correlationId, traceId: envelope.traceId },
        clock,
      );
    },
  });

  const examEligibilityConsumer = new IdempotentConsumer({
    pool: examPool,
    schema: 'examination',
    serviceName: 'candidate-exam-service',
    consumerGroup: 'candidate-exam-examination-eligibility-v1',
    queueName: 'examination.eligibility.q',
    routingKeys: [EVENT_TYPES.APPLICATION_SUBMITTED, EVENT_TYPES.PAYMENT_SUCCEEDED],
    rmq,
    logger,
    metrics,
    handler: async (envelope, txClient) => {
      await handleExaminationEligibilityEvent(
        txClient,
        envelope.eventType,
        envelope.payload,
        clock,
      );
    },
  });

  const cardProjectionConsumer = new IdempotentConsumer({
    pool: cardPool,
    schema: 'admit_card',
    serviceName: 'candidate-exam-service',
    consumerGroup: 'candidate-exam-admit-card-projection-v1',
    queueName: 'admit-card.projection.q',
    routingKeys: [
      EVENT_TYPES.APPLICATION_SUBMITTED,
      EVENT_TYPES.CANDIDATE_PHOTO_UPDATED,
      EVENT_TYPES.CENTRE_CANCELLED,
      EVENT_TYPES.CAPACITY_SHORTFALL_DETECTED,
    ],
    rmq,
    logger,
    metrics,
    handler: async (envelope, txClient) => {
      const outcome = await handleAdmitCardProjectionEvent(
        txClient,
        envelope.eventType,
        envelope.payload,
        clock,
        { correlationId: envelope.correlationId, traceId: envelope.traceId },
      );
      if (outcome.invalidatedQrKeys.length > 0) {
        await redis.del(...outcome.invalidatedQrKeys).catch(() => {
          // Non-fatal: PostgreSQL remains authoritative
        });
      }
      if (outcome.queuedUrgentJob) {
        setTimeout(() => {
          void cardOutboxRelay
            .flushOnce()
            .catch((err) => logger.warn({ err }, 'Urgent admit-card outbox flush error'));
        }, 50);
      }
    },
  });

  await Promise.all([
    paymentConsumer.start(),
    examEligibilityConsumer.start(),
    cardProjectionConsumer.start(),
  ]);
  appOutboxRelay.startPolling(300);
  examOutboxRelay.startPolling(300);
  cardOutboxRelay.startPolling(300);

  const examService = new ExaminationService(examPool, clock, () => {
    void examOutboxRelay
      .flushOnce()
      .catch((err) => logger.warn({ err }, 'Immediate exam outbox flush error'));
  });

  const cardService = new AdmitCardService(cardPool, env.ADMIT_CARD_QR_SECRET, clock, redis, () => {
    void cardOutboxRelay
      .flushOnce()
      .catch((err) => logger.warn({ err }, 'Immediate admit-card outbox flush error'));
  });

  /**
   * Synchronizes candidate profiles (appPool) and active allocations (examPool) into
   * admit_card.card_candidate_projections via DTOs (zero cross-schema SQL joins).
   */
  const syncAdmitCardProjections = async (): Promise<number> => {
    const [appRes, allocRes] = await Promise.all([
      appPool.query<{
        application_id: string;
        candidate_id: string;
        application_number: string;
        full_name: string | null;
        photo_object_key: string | null;
        photo_version: number | null;
      }>(
        `SELECT a.id AS application_id, a.candidate_id, a.application_number,
                p.full_name, p.photo_object_key, p.photo_version
         FROM application.applications a
         LEFT JOIN application.candidate_profiles p ON p.candidate_id = a.candidate_id
         WHERE a.status = 'PAYMENT_CONFIRMED'`,
      ),
      examPool.query<{
        application_id: string;
        candidate_id: string;
        centre_id: string;
        centre_code: string;
        centre_name: string;
        district_code: string;
        address: string;
        shift_code: string;
        exam_date: Date;
        start_time: string;
        end_time: string;
        seat_number: number;
        allocation_version: number;
        is_accessible_seat: boolean;
        status: string;
      }>(
        `SELECT a.application_id, a.candidate_id, a.centre_id, ec.centre_code, ec.name AS centre_name,
                ec.district_code, ec.address, es.shift_code, es.exam_date, es.start_time, es.end_time,
                a.seat_number, a.allocation_version, a.is_accessible_seat, a.status
         FROM examination.allocations a
         JOIN examination.exam_centres ec ON ec.id = a.centre_id
         JOIN examination.exam_shifts es ON es.id = a.shift_id
         WHERE a.status = 'ACTIVE'`,
      ),
    ]);

    const allocByApp = new Map(allocRes.rows.map((r) => [r.application_id, r]));
    const rows: ProjectionSyncRow[] = appRes.rows.map((appRow) => {
      const alloc = allocByApp.get(appRow.application_id);
      return {
        applicationId: appRow.application_id,
        candidateId: appRow.candidate_id,
        applicationNumber: appRow.application_number,
        fullName: appRow.full_name,
        photoObjectKey: appRow.photo_object_key,
        photoVersion: appRow.photo_version ?? 1,
        centreId: alloc?.centre_id ?? null,
        centreCode: alloc?.centre_code ?? null,
        centreName: alloc?.centre_name ?? null,
        districtCode: alloc?.district_code ?? null,
        address: alloc?.address ?? null,
        shiftCode: alloc?.shift_code ?? null,
        examDate: alloc?.exam_date ? alloc.exam_date.toISOString().slice(0, 10) : null,
        startTime: alloc?.start_time ?? null,
        endTime: alloc?.end_time ?? null,
        seatNumber: alloc?.seat_number ?? null,
        allocationVersion: alloc?.allocation_version ?? 0,
        isAccessibleSeat: alloc?.is_accessible_seat ?? false,
        allocationStatus: alloc?.status ?? 'UNALLOCATED',
      };
    });
    return cardService.syncProjections(rows);
  };

  // Backfill any PAYMENT_CONFIRMED applications created before examination consumers existed
  try {
    const confirmedRes = await appPool.query<{
      id: string;
      candidate_id: string;
      application_number: string;
      district_preferences: unknown;
      accessibility_snapshot: { groundFloor?: boolean; scribeExtraTime?: boolean } | null;
      submitted_at: Date;
    }>(
      `SELECT id, candidate_id, application_number, district_preferences, accessibility_snapshot, submitted_at
       FROM application.applications
       WHERE status = 'PAYMENT_CONFIRMED' AND submitted_at IS NOT NULL`,
    );
    const synced = await examService.syncConfirmedApplications(
      confirmedRes.rows.map((r) => ({
        applicationId: r.id,
        candidateId: r.candidate_id,
        applicationNumber: r.application_number,
        districtPreferences: r.district_preferences,
        groundFloorRequired: Boolean(r.accessibility_snapshot?.groundFloor),
        scribeExtraTimeRequired: Boolean(r.accessibility_snapshot?.scribeExtraTime),
        submittedAt: r.submitted_at,
      })),
    );
    if (synced > 0) {
      logger.info({ synced }, 'Synchronized PAYMENT_CONFIRMED applications into examination');
    }
  } catch (err) {
    logger.warn({ err }, 'Initial application-to-examination backfill skipped');
  }

  try {
    const syncedCards = await syncAdmitCardProjections();
    if (syncedCards > 0) {
      logger.info({ syncedCards }, 'Synchronized admit card projections');
    }
  } catch (err) {
    logger.warn({ err }, 'Initial admit card projection sync skipped');
  }

  const app = createCandidateExamApp({
    prisma,
    storage,
    tokenVerifier,
    internalServiceSecret: env.INTERNAL_SERVICE_SECRET,
    clock,
    logger,
    metrics,
    onOutboxQueued: () => {
      void appOutboxRelay
        .flushOnce()
        .catch((err) => logger.warn({ err }, 'Immediate app outbox flush error'));
    },
    examination: {
      examPool,
      examService,
    },
    admitCard: {
      cardPool,
      cardService,
      cardStorage,
      qrSecret: env.ADMIT_CARD_QR_SECRET,
      onSyncRequested: syncAdmitCardProjections,
    },
    checkHealth: async () => {
      const [appPg, examPg, cardPg, broker] = await Promise.all([
        checkPostgresHealth(appPool),
        checkPostgresHealth(examPool),
        checkPostgresHealth(cardPool),
        rmq.checkHealth(),
      ]);
      return {
        ok: appPg.ok && examPg.ok && cardPg.ok && broker.ok,
        details: {
          applicationDb: appPg,
          examinationDb: examPg,
          admitCardDb: cardPg,
          rabbitmq: broker,
        },
      };
    },
  });

  const server = app.listen(env.CANDIDATE_EXAM_SERVICE_PORT, () => {
    logger.info(
      { port: env.CANDIDATE_EXAM_SERVICE_PORT },
      'ParikshaHub candidate-exam-service (application + examination + admit_card) listening',
    );
  });

  const shutdown = async (): Promise<void> => {
    appOutboxRelay.stop();
    examOutboxRelay.stop();
    cardOutboxRelay.stop();
    await Promise.all([
      paymentConsumer.stop(),
      examEligibilityConsumer.stop(),
      cardProjectionConsumer.stop(),
    ]);
    server.close(async () => {
      await Promise.allSettled([
        prisma.$disconnect(),
        redis.quit(),
        appPool.end(),
        examPool.end(),
        cardPool.end(),
        rmq.close(),
      ]);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
