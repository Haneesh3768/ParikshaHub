import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { ScanningWorkerProcessor, SheetObjectStorage } from '@pariksha/scanning-worker';
import { SystemClock } from '@pariksha/shared-config';
import { ScanningService } from '../../backend/services/evaluation-service/src/modules/scanning/service.js';

const SCAN_DB_URL =
  process.env.DATABASE_URL_SCANNING ??
  'postgresql://svc_scanning:dev_scan_change_me@localhost:5433/pariksha_hub?schema=scanning';
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Scenario 8 — Unreadable Sheets Enter Manual Review Without Blocking Other Sheets', () => {
  const pool = createPgPool(SCAN_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-08', 'silent');
  const metrics = createServiceMetrics('scenario-08');
  const storage = new SheetObjectStorage({
    endpoint: process.env.MINIO_ENDPOINT ?? 'http://localhost:9000',
    region: 'ap-south-1',
    accessKeyId: process.env.MINIO_ROOT_USER ?? 'pariksha_minio',
    secretAccessKey: process.env.MINIO_ROOT_PASSWORD ?? 'dev_minio_change_me',
    bucket: process.env.MINIO_BUCKET_SHEETS ?? 'pariksha-sheets',
  });
  const service = new ScanningService(pool, storage, clock);
  const worker = new ScanningWorkerProcessor(pool, storage, clock, logger, metrics);

  beforeAll(async () => {
    await truncateAsMigrator(`
      TRUNCATE TABLE
        scanning.manual_review_items,
        scanning.answer_sheets,
        scanning.scanning_batch_chunks,
        scanning.scanning_batches,
        scanning.outbox_events,
        scanning.processed_events
      CASCADE
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('routes low-confidence unreadable sheets to manual review while ingesting all readable sheets', async () => {
    const batch = (await service.createBatch({
      batchCode: 'BAT-S8-001',
      centreCode: 'CTR-02',
      shiftCode: 'SHIFT-2',
      expectedSheets: 4,
      totalChunks: 1,
    })) as { id: string };

    for (let i = 1; i <= 3; i += 1) {
      await service.uploadSheet({
        batchId: batch.id,
        sheetCode: `S8-GOOD-${i}`,
        applicationId: crypto.randomUUID(),
        candidateId: crypto.randomUUID(),
        shiftCode: 'SHIFT-2',
        imageBuffer: Buffer.concat([TINY_PNG, Buffer.from(`S8-GOOD-${i}`)]),
        mimeType: 'image/png',
        responsesJson: { '1': 'A', '2': 'B' },
        omrConfidence: 0.96,
      });
    }

    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S8-UNREADABLE',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-2',
      imageBuffer: Buffer.concat([TINY_PNG, Buffer.from('S8-UNREADABLE')]),
      mimeType: 'image/png',
      responsesJson: null,
      omrConfidence: 0.25,
    });

    const out = await worker.processBatch(batch.id);
    expect(out.status).toBe('COMPLETED_WITH_REVIEW');
    expect(out.ingestedCount).toBe(3);
    expect(out.unreadableReviewCount).toBe(1);

    const rev = await pool.query<{ reason: string; status: string }>(
      `SELECT reason, status FROM scanning.manual_review_items`,
    );
    expect(rev.rows).toEqual([{ reason: 'UNREADABLE_OMR', status: 'OPEN' }]);
  });
});
