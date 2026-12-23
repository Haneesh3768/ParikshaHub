import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool } from '@pariksha/database';
import { truncateAsMigrator } from '../../helpers/db-admin.js';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { ScanningWorkerProcessor, SheetObjectStorage } from '@pariksha/scanning-worker';
import { SystemClock } from '@pariksha/shared-config';
import { ScanningService } from '../../../backend/services/evaluation-service/src/modules/scanning/service.js';

const SCAN_DB_URL =
  process.env.DATABASE_URL_SCANNING ??
  'postgresql://svc_scanning:dev_scan_change_me@localhost:5433/pariksha_hub?schema=scanning';
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Scanning & Reconciliation Integration — 3-Way Attendance Reconciliation Cutoff & Manual Review', () => {
  const pool = createPgPool(SCAN_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scanning-reconcile-int', 'silent');
  const metrics = createServiceMetrics('scanning-reconcile-int');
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

  it('flags sheets of ABSENT candidates, blocks reconciliation until resolved, and emits attendance.shift.reconciled', async () => {
    const appPresent = crypto.randomUUID();
    const candPresent = crypto.randomUUID();
    const appAbsent = crypto.randomUUID();
    const candAbsent = crypto.randomUUID();
    const actor = { sub: 'exam-admin', role: 'EXAM_ADMIN', correlationId: 'p5', traceId: 'p5' };

    await service.recordAttendance(
      {
        applicationId: appPresent,
        candidateId: candPresent,
        centreCode: 'CTR-01',
        shiftCode: 'SHIFT-1',
        status: 'PRESENT',
      },
      actor,
    );
    await service.recordAttendance(
      {
        applicationId: appAbsent,
        candidateId: candAbsent,
        centreCode: 'CTR-01',
        shiftCode: 'SHIFT-1',
        status: 'ABSENT',
      },
      actor,
    );

    const batch = (await service.createBatch({
      batchCode: 'BAT-INT-P5',
      centreCode: 'CTR-01',
      shiftCode: 'SHIFT-1',
      expectedSheets: 2,
      totalChunks: 1,
    })) as { id: string };

    // Two distinct PNG buffers (append benign trailing byte so SHA-256 differs)
    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S-PRESENT-1',
      applicationId: appPresent,
      candidateId: candPresent,
      shiftCode: 'SHIFT-1',
      imageBuffer: Buffer.concat([TINY_PNG, Buffer.from([1])]),
      mimeType: 'image/png',
      responsesJson: { '1': 'A', '2': 'B' },
      omrConfidence: 0.99,
    });
    await service.uploadSheet({
      batchId: batch.id,
      sheetCode: 'S-ABSENT-1',
      applicationId: appAbsent,
      candidateId: candAbsent,
      shiftCode: 'SHIFT-1',
      imageBuffer: Buffer.concat([TINY_PNG, Buffer.from([2])]),
      mimeType: 'image/png',
      responsesJson: { '1': 'C', '2': 'D' },
      omrConfidence: 0.99,
    });

    const proc = await worker.processBatch(batch.id);
    expect(proc.ingestedCount).toBe(1);
    expect(proc.flaggedAbsentCount).toBe(1);

    // Reconciliation MUST report DISCREPANCY_REVIEW while absent-sheet mismatch is OPEN
    const blocked = await service.reconcileShift('SHIFT-1', 2, actor);
    expect(blocked.state).toBe('DISCREPANCY_REVIEW');
    expect(blocked.mismatchCount).toBeGreaterThan(0);

    // Reject the invalid absent sheet in manual review
    const revRes = await pool.query<{ id: string }>(
      `SELECT id FROM scanning.manual_review_items WHERE reason = 'ATTENDANCE_MISMATCH' LIMIT 1`,
    );
    await service.resolveManualReview(
      revRes.rows[0]!.id,
      { decision: 'REJECTED', resolutionNote: 'Verified candidate left hall before exam started' },
      actor,
    );

    // Re-running reconciliation now reaches RECONCILED_FINAL!
    const ok = await service.reconcileShift('SHIFT-1', 2, actor);
    expect(ok.state).toBe('RECONCILED_FINAL');
    expect(ok.mismatchCount).toBe(0);

    const outboxRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM scanning.outbox_events WHERE event_type = 'attendance.shift.reconciled'`,
    );
    expect(Number(outboxRes.rows[0]?.cnt)).toBe(1);
  });
});
