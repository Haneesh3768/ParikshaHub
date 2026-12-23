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
const QR_SECRET = 'scenario-06-qr-secret-2026';

describe('Scenario 6 — Candidates Download Admit Cards Concurrently While Generation Is Still Running', () => {
  const pool = createPgPool(CARD_DB_URL, 15);
  const clock = new SystemClock();
  const logger = createLogger('scenario-06', 'silent');
  const metrics = createServiceMetrics('scenario-06');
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

  it('serves valid PDF bytes concurrently while worker continues generating remaining cards', async () => {
    const total = 16;
    const rows = Array.from({ length: total }, (_, idx) => ({
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      applicationNumber: `PH2026-S6-${String(idx + 1).padStart(4, '0')}`,
      fullName: `Scenario 6 Candidate ${idx + 1}`,
      photoObjectKey: null,
      photoVersion: 1,
      centreId: crypto.randomUUID(),
      centreCode: 'CTR-DIST-02-01',
      centreName: 'District 02 Centre',
      districtCode: 'DIST-02',
      address: 'Sector 4',
      shiftCode: 'SHIFT-2',
      examDate: '2027-01-10',
      startTime: '14:30',
      endTime: '17:30',
      seatNumber: idx + 1,
      allocationVersion: 1,
      isAccessibleSeat: false,
      allocationStatus: 'ACTIVE',
    }));

    await cardService.syncProjections(rows);
    const job = await cardService.createBulkGenerationJob({
      sub: 's6-admin',
      role: 'EXAM_ADMIN',
      correlationId: 's6',
      traceId: 's6',
    });

    let downloadsCompleted = 0;
    const downloadPromises: Array<Promise<void>> = [];

    const genPromise = worker.processJob(job.jobId, {
      batchSize: 4,
      afterItemCommit: async () => {
        const readyRes = await pool.query<{ id: string; pdf_object_key: string }>(
          `SELECT id, pdf_object_key FROM admit_card.admit_cards WHERE status = 'VALID' ORDER BY generated_at DESC LIMIT 2`,
        );
        for (const c of readyRes.rows) {
          downloadPromises.push(
            (async () => {
              const buf = await storage.downloadPdf(c.pdf_object_key);
              expect(buf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
              await pool.query(
                `UPDATE admit_card.admit_cards SET download_count = download_count + 1 WHERE id = $1::uuid`,
                [c.id],
              );
              downloadsCompleted += 1;
            })(),
          );
        }
      },
    });

    await genPromise;
    await Promise.all(downloadPromises);

    expect(downloadsCompleted).toBeGreaterThanOrEqual(total);
    const statsRes = await pool.query<{ valid_cards: string; total_downloads: string }>(
      `SELECT COUNT(*)::text AS valid_cards, SUM(download_count)::text AS total_downloads
       FROM admit_card.admit_cards WHERE status = 'VALID'`,
    );
    expect(Number(statsRes.rows[0]?.valid_cards)).toBe(total);
    expect(Number(statsRes.rows[0]?.total_downloads)).toBe(downloadsCompleted);
  });
});
