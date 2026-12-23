import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdmitCardStorage, AdmitCardWorkerProcessor } from '@pariksha/admit-card-worker';
import { EVENT_TYPES, signAdmitCardQrToken } from '@pariksha/contracts';
import { createPgPool, withTransaction } from '@pariksha/database';
import { truncateAsMigrator } from '../../helpers/db-admin.js';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock } from '@pariksha/shared-config';
import {
  AdmitCardService,
  handleAdmitCardProjectionEvent,
} from '../../../backend/services/candidate-exam-service/src/modules/admit-card/service.js';

const CARD_DB_URL =
  process.env.DATABASE_URL_ADMIT_CARD ??
  'postgresql://svc_admit_card:dev_card_change_me@localhost:5433/pariksha_hub?schema=admit_card';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://:dev_redis_change_me@localhost:6379';
const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9000';
const QR_SECRET = 'integration-test-qr-secret-2026';

describe('Admit Card Integration — Admit Card PDF/MinIO, Authoritative QR & Centre Cancellation', () => {
  const pool = createPgPool(CARD_DB_URL, 10);
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const clock = new SystemClock();
  const logger = createLogger('admit-card-int', 'silent');
  const metrics = createServiceMetrics('admit-card-int');
  const storage = new AdmitCardStorage({
    endpoint: MINIO_ENDPOINT,
    region: 'ap-south-1',
    accessKeyId: process.env.MINIO_ROOT_USER ?? 'pariksha_minio',
    secretAccessKey: process.env.MINIO_ROOT_PASSWORD ?? 'dev_minio_change_me',
    docsBucket: process.env.MINIO_BUCKET_DOCS ?? 'pariksha-docs',
    cardsBucket: process.env.MINIO_BUCKET_CARDS ?? 'pariksha-cards',
  });
  const cardService = new AdmitCardService(pool, QR_SECRET, clock, redis);
  const worker = new AdmitCardWorkerProcessor(
    pool,
    storage,
    QR_SECRET,
    clock,
    logger,
    metrics,
    redis,
  );

  beforeAll(async () => {
    await redis.connect().catch(() => undefined);
    await truncateAsMigrator(`
      TRUNCATE TABLE
        admit_card.admit_cards,
        admit_card.admit_card_job_items,
        admit_card.admit_card_jobs,
        admit_card.card_candidate_projections,
        admit_card.outbox_events,
        admit_card.processed_events
      CASCADE
    `);
  });

  afterAll(async () => {
    await Promise.allSettled([redis.quit(), pool.end()]);
  });

  it('generates PDF to MinIO, enforces uq_one_valid_card_per_app, resists poisoned Redis cache, and invalidates on centre.cancelled', async () => {
    const appId = crypto.randomUUID();
    const candId = crypto.randomUUID();
    const centreId = crypto.randomUUID();

    await cardService.syncProjections([
      {
        applicationId: appId,
        candidateId: candId,
        applicationNumber: 'PH2026-INT401',
        fullName: 'Priya Sharma',
        photoObjectKey: null,
        photoVersion: 1,
        centreId,
        centreCode: 'CTR-DIST-01-01',
        centreName: 'District 01 Main Centre',
        districtCode: 'DIST-01',
        address: 'Sector 1, District 01',
        shiftCode: 'SHIFT-1',
        examDate: '2027-01-10',
        startTime: '09:00',
        endTime: '12:00',
        seatNumber: 14,
        allocationVersion: 1,
        isAccessibleSeat: true,
        allocationStatus: 'ACTIVE',
      },
    ]);

    const job = await cardService.createBulkGenerationJob({
      sub: 'exam-admin',
      role: 'EXAM_ADMIN',
      correlationId: 'p4-int',
      traceId: 'p4-int',
    });
    expect(job.totalCards).toBe(1);

    const processed = await worker.processJob(job.jobId);
    expect(processed.status).toBe('COMPLETED');
    expect(processed.generatedCount).toBe(1);

    const cardRowRes = await pool.query<{
      id: string;
      pdf_object_key: string;
      qr_token_jti: string;
      card_version: number;
      status: string;
    }>(
      `SELECT id, pdf_object_key, qr_token_jti, card_version, status FROM admit_card.admit_cards WHERE application_id = $1::uuid`,
      [appId],
    );
    const card = cardRowRes.rows[0]!;
    expect(card.status).toBe('VALID');

    // Download actual PDF bytes from MinIO and assert %PDF- header
    const pdfBytes = await storage.downloadPdf(card.pdf_object_key);
    expect(pdfBytes.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    // DB partial unique index must reject a second VALID card for the same application
    await expect(
      pool.query(
        `INSERT INTO admit_card.admit_cards (
          id, application_id, candidate_id, card_number, card_version, status,
          allocation_version, photo_version, pdf_object_key, pdf_sha256, qr_token_jti, qr_signature
         ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'AC-DUP-TEST', 99, 'VALID',
          1, 1, 'cards/dup.pdf', 'abc', $4::uuid, 'sig'
         )`,
        [crypto.randomUUID(), appId, candId, crypto.randomUUID()],
      ),
    ).rejects.toThrow();

    const { token } = signAdmitCardQrToken(
      {
        cardId: card.id,
        applicationId: appId,
        cardVersion: card.card_version,
        qrTokenJti: card.qr_token_jti,
      },
      QR_SECRET,
    );

    const validVerify = await cardService.verifyQrToken(token);
    expect(validVerify.valid).toBe(true);
    expect(validVerify.authoritativeSource).toBe('POSTGRESQL');

    // Cancel the centre via domain event projection
    await withTransaction(pool, async (client) => {
      await handleAdmitCardProjectionEvent(
        client,
        EVENT_TYPES.CENTRE_CANCELLED,
        {
          cancelledCentreId: centreId,
          affectedApplicationIds: [appId],
          reallocationStatus: 'REALLOCATION_QUEUED',
        },
        clock,
        { correlationId: 'p4-cancel', traceId: 'p4-cancel' },
      );
    });

    // Poison Redis intentionally with a STALE "VALID" record (Correction #9 proof!)
    await redis
      .set(
        `qr:card:${card.qr_token_jti}`,
        JSON.stringify({ status: 'VALID', cardVersion: 1 }),
        'EX',
        300,
      )
      .catch(() => undefined);

    // Authoritative verification MUST still report INVALID
    const revokedVerify = await cardService.verifyQrToken(token);
    expect(revokedVerify.valid).toBe(false);
    expect(revokedVerify.status).toBe('INVALID');
    expect(revokedVerify.invalidationReason).toBe('CENTRE_CANCELLED');
  });
});
