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

describe('Scenario 16 — Corrupt Answer Sheet Images Never Block Other Jobs', () => {
  const pool = createPgPool(SCAN_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-16', 'silent');
  const metrics = createServiceMetrics('scenario-16');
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

  it('isolates corrupt magic bytes & truncated payloads into CORRUPT_REVIEW while valid sheets succeed', async () => {
    const batch = (await service.createBatch({
      batchCode: 'BAT-S16-001',
      centreCode: 'CTR-03',
      shiftCode: 'SHIFT-3',
      expectedSheets: 4,
      totalChunks: 1,
    })) as { id: string };

    // 2 valid sheets + 1 garbage byte file + 1 tiny truncated file
    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S16-VALID-1',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-3',
      imageBuffer: Buffer.concat([TINY_PNG, Buffer.from('V1')]),
      mimeType: 'image/png',
      responsesJson: { '1': 'D' },
      omrConfidence: 0.99,
    });
    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S16-CORRUPT-GARBAGE',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-3',
      imageBuffer: Buffer.from('GARBAGE_NOT_PNG_OR_JPEG_HEADER'),
      mimeType: 'image/png',
      responsesJson: { '1': 'A' },
      omrConfidence: 0.99,
    });
    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S16-CORRUPT-SHORT',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-3',
      imageBuffer: Buffer.from([0x00, 0x01, 0x02]),
      mimeType: 'image/png',
      responsesJson: { '1': 'B' },
      omrConfidence: 0.99,
    });
    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S16-VALID-2',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-3',
      imageBuffer: Buffer.concat([TINY_PNG, Buffer.from('V2')]),
      mimeType: 'image/png',
      responsesJson: { '1': 'C' },
      omrConfidence: 0.99,
    });

    const out = await worker.processBatch(batch.id);
    expect(out.status).toBe('COMPLETED_WITH_REVIEW');
    expect(out.ingestedCount).toBe(2);
    expect(out.corruptReviewCount).toBe(2);

    const revRes = await pool.query<{ reason: string; cnt: string }>(
      `SELECT reason, COUNT(*)::text AS cnt FROM scanning.manual_review_items GROUP BY reason`,
    );
    expect(revRes.rows).toEqual([{ reason: 'CORRUPT_IMAGE', cnt: '2' }]);
  });
});
