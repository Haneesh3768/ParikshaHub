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

describe('Scenario 7 — Scanning Batch Breaks Halfway, Resumes & Re-Uploads Without Duplicates', () => {
  const pool = createPgPool(SCAN_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-07', 'silent');
  const metrics = createServiceMetrics('scenario-07');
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
        scanning.attendance_records,
        scanning.shift_reconciliations,
        scanning.outbox_events,
        scanning.processed_events
      CASCADE
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('resumes missing chunk after interruption and deduplicates re-uploaded sheets by SHA-256', async () => {
    const batch = (await service.createBatch({
      batchCode: 'BAT-S7-001',
      centreCode: 'CTR-01',
      shiftCode: 'SHIFT-1',
      expectedSheets: 2,
      totalChunks: 3,
    })) as { id: string };

    // Upload chunks 0 and 1, then simulate mid-upload break
    await service.uploadChunk(batch.id, 0, Buffer.from('chunk-0'));
    await service.uploadChunk(batch.id, 1, Buffer.from('chunk-1'));
    const interrupted = await service.markBatchInterrupted(batch.id);
    expect(interrupted.status).toBe('INTERRUPTED');
    expect(interrupted.missingChunks).toEqual([2]);

    // Resume only the missing chunk (plus replay chunk 0 idempotently)
    await service.uploadChunk(batch.id, 0, Buffer.from('chunk-0'));
    const completed = await service.uploadChunk(batch.id, 2, Buffer.from('chunk-2'));
    expect(completed.receivedChunks).toBe(3);
    expect(completed.status).toBe('UPLOADED');

    const sheetA = Buffer.concat([TINY_PNG, Buffer.from('S7-A')]);
    const sheetB = Buffer.concat([TINY_PNG, Buffer.from('S7-B')]);

    const firstA = await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S7-SHEET-A',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-1',
      imageBuffer: sheetA,
      mimeType: 'image/png',
      responsesJson: { '1': 'A' },
      omrConfidence: 0.99,
    });
    const firstB = await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S7-SHEET-B',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-1',
      imageBuffer: sheetB,
      mimeType: 'image/png',
      responsesJson: { '1': 'B' },
      omrConfidence: 0.99,
    });
    expect(firstA.outcome).toBe('ACCEPTED');
    expect(firstB.outcome).toBe('ACCEPTED');

    // Re-upload the ENTIRE batch again -> MUST return DUPLICATE_IGNORED
    const replayA = await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S7-SHEET-A-REPLAY',
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      shiftCode: 'SHIFT-1',
      imageBuffer: sheetA,
      mimeType: 'image/png',
      responsesJson: { '1': 'A' },
      omrConfidence: 0.99,
    });
    expect(replayA.outcome).toBe('DUPLICATE_IGNORED');
    expect(replayA.sheetId).toBe(firstA.sheetId);

    const res = await worker.processBatch(batch.id);
    expect(res.ingestedCount).toBe(2);

    const outboxRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM scanning.outbox_events WHERE event_type = 'sheet.ingested'`,
    );
    expect(Number(outboxRes.rows[0]?.cnt)).toBe(2);
  });
});
