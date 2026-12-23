import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdmitCardStorage, AdmitCardWorkerProcessor } from '@pariksha/admit-card-worker';
import { EVENT_TYPES, signAdmitCardQrToken } from '@pariksha/contracts';
import { createPgPool, withTransaction } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock } from '@pariksha/shared-config';
import {
  AdmitCardService,
  handleAdmitCardProjectionEvent,
} from '../../backend/services/candidate-exam-service/src/modules/admit-card/service.js';

const CARD_DB_URL =
  process.env.DATABASE_URL_ADMIT_CARD ??
  'postgresql://svc_admit_card:dev_card_change_me@localhost:5433/pariksha_hub?schema=admit_card';
const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9000';
const QR_SECRET = 'scenario-05-qr-secret-2026';

describe('Scenario 5 — Photo Update Regenerates ONLY Affected Admit Card With Urgent Priority 10', () => {
  const pool = createPgPool(CARD_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-05', 'silent');
  const metrics = createServiceMetrics('scenario-05');
  const storage = new AdmitCardStorage({
    endpoint: MINIO_ENDPOINT,
    region: 'ap-south-1',
    accessKeyId: process.env.MINIO_ROOT_USER ?? 'pariksha_minio',
    secretAccessKey: process.env.MINIO_ROOT_PASSWORD ?? 'dev_minio_change_me',
    docsBucket: process.env.MINIO_BUCKET_DOCS ?? 'pariksha-docs',
    cardsBucket: process.env.MINIO_BUCKET_CARDS ?? 'pariksha-cards',
  });
  const cardService = new AdmitCardService(pool, QR_SECRET, clock);
  const worker = new AdmitCardWorkerProcessor(pool, storage, QR_SECRET, clock, logger, metrics);

  beforeAll(async () => {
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
    await pool.end();
  });

  it('queues priority 10 urgent regeneration for updated candidate only and invalidates old v1 QR', async () => {
    const targetAppId = crypto.randomUUID();
    const targetCandId = crypto.randomUUID();
    const bystanderAppId = crypto.randomUUID();
    const bystanderCandId = crypto.randomUUID();

    await cardService.syncProjections([
      {
        applicationId: targetAppId,
        candidateId: targetCandId,
        applicationNumber: 'PH2026-S5-0001',
        fullName: 'Target Candidate',
        photoObjectKey: null,
        photoVersion: 1,
        centreId: crypto.randomUUID(),
        centreCode: 'CTR-DIST-01-01',
        centreName: 'District 01 Centre',
        districtCode: 'DIST-01',
        address: 'Sector 1',
        shiftCode: 'SHIFT-1',
        examDate: '2027-01-10',
        startTime: '09:00',
        endTime: '12:00',
        seatNumber: 1,
        allocationVersion: 1,
        isAccessibleSeat: false,
        allocationStatus: 'ACTIVE',
      },
      {
        applicationId: bystanderAppId,
        candidateId: bystanderCandId,
        applicationNumber: 'PH2026-S5-0002',
        fullName: 'Bystander Candidate',
        photoObjectKey: null,
        photoVersion: 1,
        centreId: crypto.randomUUID(),
        centreCode: 'CTR-DIST-01-01',
        centreName: 'District 01 Centre',
        districtCode: 'DIST-01',
        address: 'Sector 1',
        shiftCode: 'SHIFT-1',
        examDate: '2027-01-10',
        startTime: '09:00',
        endTime: '12:00',
        seatNumber: 2,
        allocationVersion: 1,
        isAccessibleSeat: false,
        allocationStatus: 'ACTIVE',
      },
    ]);

    const initialJob = await cardService.createBulkGenerationJob({
      sub: 's5-admin',
      role: 'EXAM_ADMIN',
      correlationId: 's5',
      traceId: 's5',
    });
    await worker.processJob(initialJob.jobId);

    const oldV1Res = await pool.query<{ id: string; qr_token_jti: string }>(
      `SELECT id, qr_token_jti FROM admit_card.admit_cards WHERE application_id = $1::uuid AND card_version = 1`,
      [targetAppId],
    );
    const oldV1 = oldV1Res.rows[0]!;
    const oldV1Token = signAdmitCardQrToken(
      {
        cardId: oldV1.id,
        applicationId: targetAppId,
        cardVersion: 1,
        qrTokenJti: oldV1.qr_token_jti,
      },
      QR_SECRET,
    ).token;

    // Candidate updates photo -> triggers candidate.photo.updated event
    await withTransaction(pool, async (client) => {
      const outcome = await handleAdmitCardProjectionEvent(
        client,
        EVENT_TYPES.CANDIDATE_PHOTO_UPDATED,
        {
          candidateId: targetCandId,
          photoVersion: 2,
          photoObjectKey: `photos/${targetCandId}/v2.png`,
        },
        clock,
        { correlationId: 's5-photo', traceId: 's5-photo' },
      );
      expect(outcome.queuedUrgentJob).toBe(true);
    });

    // Assert urgent priority 10 job queued for ONLY 1 card
    const urgentJobRes = await pool.query<{
      id: string;
      priority: number;
      total_cards: number;
      job_mode: string;
    }>(
      `SELECT id, priority, total_cards, job_mode FROM admit_card.admit_card_jobs WHERE job_mode = 'URGENT_PHOTO'`,
    );
    expect(urgentJobRes.rows).toHaveLength(1);
    expect(urgentJobRes.rows[0]?.priority).toBe(10);
    expect(urgentJobRes.rows[0]?.total_cards).toBe(1);

    // Outbox routingKey must target admit_card.job.requested.urgent
    const outboxRes = await pool.query<{ payload: { routingKey?: string; priority?: number } }>(
      `SELECT payload FROM admit_card.outbox_events WHERE aggregate_id = $1`,
      [urgentJobRes.rows[0]!.id],
    );
    expect(outboxRes.rows[0]?.payload.routingKey).toBe('admit_card.job.requested.urgent');
    expect(outboxRes.rows[0]?.payload.priority).toBe(10);

    await worker.processJob(urgentJobRes.rows[0]!.id);

    // Target v1 must be INVALID (replacedByCardId = v2); v2 must be VALID with photo_version = 2
    const targetCards = await pool.query<{
      id: string;
      card_version: number;
      status: string;
      photo_version: number;
      invalidation_reason: string | null;
      replaced_by_card_id: string | null;
      qr_token_jti: string;
    }>(
      `SELECT id, card_version, status, photo_version, invalidation_reason, replaced_by_card_id, qr_token_jti
       FROM admit_card.admit_cards
       WHERE application_id = $1::uuid
       ORDER BY card_version ASC`,
      [targetAppId],
    );
    expect(targetCards.rows).toHaveLength(2);
    expect(targetCards.rows[0]?.status).toBe('INVALID');
    expect(targetCards.rows[0]?.invalidation_reason).toBe('PHOTO_UPDATED');
    expect(targetCards.rows[0]?.replaced_by_card_id).toBe(targetCards.rows[1]?.id);
    expect(targetCards.rows[1]?.status).toBe('VALID');
    expect(targetCards.rows[1]?.photo_version).toBe(2);

    // Bystander must remain untouched on a single v1 VALID card
    const bystanderCards = await pool.query<{ card_version: number; status: string }>(
      `SELECT card_version, status FROM admit_card.admit_cards WHERE application_id = $1::uuid`,
      [bystanderAppId],
    );
    expect(bystanderCards.rows).toEqual([{ card_version: 1, status: 'VALID' }]);

    // QR verification rejects old v1 and accepts new v2
    expect((await cardService.verifyQrToken(oldV1Token)).valid).toBe(false);
    const newV2Token = signAdmitCardQrToken(
      {
        cardId: targetCards.rows[1]!.id,
        applicationId: targetAppId,
        cardVersion: 2,
        qrTokenJti: targetCards.rows[1]!.qr_token_jti,
      },
      QR_SECRET,
    ).token;
    expect((await cardService.verifyQrToken(newV2Token)).valid).toBe(true);
  });
});
