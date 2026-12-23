import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdmitCardStorage, AdmitCardWorkerProcessor } from '@pariksha/admit-card-worker';
import { createPgPool } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock } from '@pariksha/shared-config';
import { AdmitCardService } from '../../backend/services/candidate-exam-service/src/modules/admit-card/service.js';

const CARD_DB_URL =
  process.env.DATABASE_URL_ADMIT_CARD ??
  'postgresql://svc_admit_card:dev_card_change_me@localhost:5433/pariksha_hub?schema=admit_card';
const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9000';
const QR_SECRET = 'scenario-04-qr-secret-2026';

describe('Scenario 4 — Admit Card Worker Crashes Halfway & Recovers Without Missing or Duplicating Cards', () => {
  const pool = createPgPool(CARD_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-04', 'silent');
  const metrics = createServiceMetrics('scenario-04');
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

  it('recovers from mid-batch crash at 6/12 cards and produces exactly 12 unique VALID cards', async () => {
    const total = 12;
    const rows = Array.from({ length: total }, (_, idx) => ({
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      applicationNumber: `PH2026-S4-${String(idx + 1).padStart(4, '0')}`,
      fullName: `Scenario 4 Candidate ${idx + 1}`,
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
      seatNumber: idx + 1,
      allocationVersion: 1,
      isAccessibleSeat: false,
      allocationStatus: 'ACTIVE',
    }));

    await cardService.syncProjections(rows);
    const job = await cardService.createBulkGenerationJob({
      sub: 's4-admin',
      role: 'EXAM_ADMIN',
      correlationId: 's4',
      traceId: 's4',
    });

    // Crash worker halfway through (after card #6 commits)
    await expect(
      worker.processJob(job.jobId, { batchSize: 4, simulateCrashAfter: 6 }),
    ).rejects.toThrow(/SIMULATED_WORKER_CRASH/);

    const midState = await pool.query<{
      status: string;
      generated_count: number;
      last_processed_index: number;
    }>(
      `SELECT status, generated_count, last_processed_index FROM admit_card.admit_card_jobs WHERE id = $1::uuid`,
      [job.jobId],
    );
    expect(midState.rows[0]?.status).toBe('RUNNING');
    expect(midState.rows[0]?.generated_count).toBe(6);
    expect(midState.rows[0]?.last_processed_index).toBe(6);

    // Restart worker and resume from checkpoint
    const resumed = await worker.processJob(job.jobId, { batchSize: 4 });
    expect(resumed.status).toBe('COMPLETED');
    expect(resumed.generatedCount).toBe(total);

    const countRes = await pool.query<{
      valid_cnt: string;
      total_cnt: string;
      distinct_apps: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'VALID')::text AS valid_cnt,
         COUNT(*)::text AS total_cnt,
         COUNT(DISTINCT application_id)::text AS distinct_apps
       FROM admit_card.admit_cards`,
    );
    expect(Number(countRes.rows[0]?.valid_cnt)).toBe(total);
    expect(Number(countRes.rows[0]?.total_cnt)).toBe(total);
    expect(Number(countRes.rows[0]?.distinct_apps)).toBe(total);

    // Re-running completed job must be a safe no-op
    const replay = await worker.processJob(job.jobId);
    expect(replay.status).toBe('COMPLETED');
    expect(replay.generatedCount).toBe(total);
  });
});
