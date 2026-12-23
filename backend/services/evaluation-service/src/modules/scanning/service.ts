import crypto from 'node:crypto';
import { EVENT_TYPES, computeSha256Hex, evaluateShiftReconciliation } from '@pariksha/contracts';
import { enqueueOutboxEvent, withTransaction, type Pool } from '@pariksha/database';
import type { SheetObjectStorage } from '@pariksha/object-storage';
import type { Clock } from '@pariksha/shared-config';

export class ScanningDomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export class ScanningService {
  constructor(
    private readonly pool: Pool,
    private readonly storage: SheetObjectStorage,
    private readonly clock: Clock,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async createBatch(input: {
    batchCode: string;
    centreCode: string;
    shiftCode: string;
    expectedSheets: number;
    totalChunks: number;
  }) {
    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO scanning.scanning_batches (
        id, batch_code, centre_code, shift_code, expected_sheets, total_chunks, status
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6, 'UPLOADING')
       ON CONFLICT (batch_code) DO UPDATE SET batch_code = EXCLUDED.batch_code
       RETURNING *`,
      [
        id,
        input.batchCode,
        input.centreCode,
        input.shiftCode,
        input.expectedSheets,
        input.totalChunks,
      ],
    );
    return res.rows[0];
  }

  /**
   * Idempotent chunk upload for resumable scanning hub batches (Scenario 7).
   */
  async uploadChunk(batchId: string, chunkIndex: number, payload: Buffer) {
    const batchRes = await this.pool.query<{ id: string; total_chunks: number; status: string }>(
      `SELECT id, total_chunks, status FROM scanning.scanning_batches WHERE id = $1::uuid`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) {
      throw new ScanningDomainError(404, 'BATCH_NOT_FOUND', 'Scanning batch not found.');
    }
    if (chunkIndex < 0 || chunkIndex >= batch.total_chunks) {
      throw new ScanningDomainError(
        400,
        'INVALID_CHUNK_INDEX',
        `chunkIndex must be between 0 and ${batch.total_chunks - 1}.`,
      );
    }

    const sha256 = computeSha256Hex(payload);
    const objectKey = `batches/${batchId}/chunk-${String(chunkIndex).padStart(4, '0')}.bin`;
    await this.storage.upload(objectKey, payload, 'application/octet-stream', sha256);

    return withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO scanning.scanning_batch_chunks (
          batch_id, chunk_index, sha256, size_bytes, object_key, uploaded_at
         ) VALUES ($1::uuid, $2, $3, $4, $5, $6::timestamptz)
         ON CONFLICT (batch_id, chunk_index) DO NOTHING`,
        [batchId, chunkIndex, sha256, payload.length, objectKey, this.clock.now().toISOString()],
      );

      const cntRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM scanning.scanning_batch_chunks WHERE batch_id = $1::uuid`,
        [batchId],
      );
      const received = Number(cntRes.rows[0]?.cnt ?? 0);
      const nextStatus = received >= batch.total_chunks ? 'UPLOADED' : 'UPLOADING';

      await client.query(
        `UPDATE scanning.scanning_batches
         SET received_chunks = $2,
             status = CASE WHEN status IN ('PROCESSING', 'COMPLETED', 'COMPLETED_WITH_REVIEW') THEN status ELSE $3 END
         WHERE id = $1::uuid`,
        [batchId, received, nextStatus],
      );

      return {
        batchId,
        chunkIndex,
        sha256,
        receivedChunks: received,
        totalChunks: batch.total_chunks,
        status: nextStatus,
      };
    });
  }

  async markBatchInterrupted(batchId: string) {
    await this.pool.query(
      `UPDATE scanning.scanning_batches SET status = 'INTERRUPTED' WHERE id = $1::uuid AND status = 'UPLOADING'`,
      [batchId],
    );
    return this.getBatchResumeState(batchId);
  }

  async getBatchResumeState(batchId: string) {
    const batchRes = await this.pool.query<{
      id: string;
      batch_code: string;
      total_chunks: number;
      received_chunks: number;
      status: string;
    }>(
      `SELECT id, batch_code, total_chunks, received_chunks, status FROM scanning.scanning_batches WHERE id = $1::uuid`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) {
      throw new ScanningDomainError(404, 'BATCH_NOT_FOUND', 'Scanning batch not found.');
    }
    const chunksRes = await this.pool.query<{ chunk_index: number }>(
      `SELECT chunk_index FROM scanning.scanning_batch_chunks WHERE batch_id = $1::uuid ORDER BY chunk_index ASC`,
      [batchId],
    );
    const receivedSet = new Set(chunksRes.rows.map((r) => r.chunk_index));
    const missingChunks: number[] = [];
    for (let i = 0; i < batch.total_chunks; i += 1) {
      if (!receivedSet.has(i)) missingChunks.push(i);
    }
    return {
      ...batch,
      receivedIndexes: Array.from(receivedSet),
      missingChunks,
    };
  }

  /**
   * Uploads one scanned answer sheet into MinIO and deduplicates by SHA-256 (Scenario 7).
   */
  async uploadSheet(input: {
    batchId: string;
    sheetCode: string;
    applicationId: string;
    candidateId: string;
    shiftCode: string;
    imageBuffer: Buffer;
    mimeType: string;
    responsesJson: Record<string, string | null> | null;
    omrConfidence: number | null;
  }): Promise<{ outcome: 'ACCEPTED' | 'DUPLICATE_IGNORED'; sheetId: string; imageSha256: string }> {
    const imageSha256 = computeSha256Hex(input.imageBuffer);

    const dupRes = await this.pool.query<{ id: string }>(
      `SELECT id FROM scanning.answer_sheets WHERE image_sha256 = $1`,
      [imageSha256],
    );
    if (dupRes.rows.length > 0) {
      return {
        outcome: 'DUPLICATE_IGNORED',
        sheetId: dupRes.rows[0]!.id,
        imageSha256,
      };
    }

    const sheetId = crypto.randomUUID();
    const objectKey = `sheets/${input.shiftCode}/${input.sheetCode}-${imageSha256.slice(0, 12)}`;
    await this.storage.upload(objectKey, input.imageBuffer, input.mimeType, imageSha256);

    const insertRes = await this.pool.query<{ id: string }>(
      `INSERT INTO scanning.answer_sheets (
        id, batch_id, sheet_code, application_id, candidate_id, shift_code,
        image_object_key, image_sha256, mime_type, status, responses_json, omr_confidence
       ) VALUES (
        $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6,
        $7, $8, $9, 'PENDING_INGEST', $10::jsonb, $11
       )
       ON CONFLICT (image_sha256) DO NOTHING
       RETURNING id`,
      [
        sheetId,
        input.batchId,
        input.sheetCode,
        input.applicationId,
        input.candidateId,
        input.shiftCode,
        objectKey,
        imageSha256,
        input.mimeType,
        input.responsesJson ? JSON.stringify(input.responsesJson) : null,
        input.omrConfidence,
      ],
    );

    if (insertRes.rows.length === 0) {
      const existing = await this.pool.query<{ id: string }>(
        `SELECT id FROM scanning.answer_sheets WHERE image_sha256 = $1`,
        [imageSha256],
      );
      return {
        outcome: 'DUPLICATE_IGNORED',
        sheetId: existing.rows[0]!.id,
        imageSha256,
      };
    }

    return { outcome: 'ACCEPTED', sheetId, imageSha256 };
  }

  async enqueueBatchIngest(batchId: string, actor: { correlationId: string; traceId: string }) {
    const nowIso = this.clock.now().toISOString();
    await withTransaction(this.pool, async (client) => {
      await enqueueOutboxEvent(client, 'scanning', {
        aggregateType: 'ScanningBatch',
        aggregateId: batchId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: 'scanning.batch.ingest_requested',
          schemaVersion: 1,
          occurredAt: nowIso,
          producer: 'evaluation-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `scan-ingest:${batchId}`,
          payload: { batchId },
        },
      });
    });
    this.onOutboxQueued?.();
    return { queued: true, batchId };
  }

  async resolveManualReview(
    reviewId: string,
    input: {
      decision: 'ACCEPTED' | 'REJECTED';
      resolutionNote: string;
      resolvedResponses?: Record<string, string | null>;
    },
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    const nowIso = this.clock.now().toISOString();
    const out = await withTransaction(this.pool, async (client) => {
      const revRes = await client.query<{
        id: string;
        sheet_id: string;
        batch_id: string;
        status: string;
      }>(
        `SELECT id, sheet_id, batch_id, status FROM scanning.manual_review_items WHERE id = $1::uuid FOR UPDATE`,
        [reviewId],
      );
      const rev = revRes.rows[0];
      if (!rev) {
        throw new ScanningDomainError(
          404,
          'REVIEW_ITEM_NOT_FOUND',
          'Manual review item not found.',
        );
      }
      if (rev.status !== 'OPEN') {
        throw new ScanningDomainError(
          409,
          'REVIEW_ALREADY_RESOLVED',
          'Review item already resolved.',
        );
      }

      const nextRevStatus =
        input.decision === 'ACCEPTED' ? 'RESOLVED_ACCEPTED' : 'RESOLVED_REJECTED';
      await client.query(
        `UPDATE scanning.manual_review_items
         SET status = $2,
             resolved_by = $3,
             resolution_note = $4,
             resolved_responses_json = $5::jsonb,
             resolved_at = $6::timestamptz
         WHERE id = $1::uuid`,
        [
          reviewId,
          nextRevStatus,
          actor.sub,
          input.resolutionNote,
          input.resolvedResponses ? JSON.stringify(input.resolvedResponses) : null,
          nowIso,
        ],
      );

      if (input.decision === 'ACCEPTED' && input.resolvedResponses) {
        const sheetRes = await client.query<{
          id: string;
          sheet_code: string;
          application_id: string;
          candidate_id: string;
          shift_code: string;
          image_object_key: string;
          image_sha256: string;
        }>(
          `UPDATE scanning.answer_sheets
           SET status = 'INGESTED',
               responses_json = $2::jsonb,
               ingested_at = $3::timestamptz
           WHERE id = $1::uuid
           RETURNING id, sheet_code, application_id, candidate_id, shift_code, image_object_key, image_sha256`,
          [rev.sheet_id, JSON.stringify(input.resolvedResponses), nowIso],
        );
        const s = sheetRes.rows[0]!;
        await enqueueOutboxEvent(client, 'scanning', {
          aggregateType: 'AnswerSheet',
          aggregateId: s.id,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.SHEET_INGESTED,
            schemaVersion: 1,
            occurredAt: nowIso,
            producer: 'evaluation-service',
            correlationId: actor.correlationId,
            traceId: actor.traceId,
            idempotencyKey: `sheet-ingested:${s.image_sha256}`,
            payload: {
              sheetId: s.id,
              sheetCode: s.sheet_code,
              batchId: rev.batch_id,
              applicationId: s.application_id,
              candidateId: s.candidate_id,
              shiftCode: s.shift_code,
              imageObjectKey: s.image_object_key,
              imageSha256: s.image_sha256,
              responses: input.resolvedResponses,
              manualReviewResolved: true,
            },
          },
        });
      } else if (input.decision === 'REJECTED') {
        await client.query(
          `UPDATE scanning.answer_sheets
           SET status = 'REJECTED_INVALID',
               error_reason = $2
           WHERE id = $1::uuid`,
          [rev.sheet_id, input.resolutionNote],
        );
      }

      await client.query(
        `INSERT INTO scanning.audit_logs (
          actor_id, actor_role, action, target_type, target_id, reason,
          after_digest, correlation_id, trace_id, occurred_at
         ) VALUES ($1, $2, 'MANUAL_REVIEW_RESOLVED', 'ManualReviewItem', $3, $4, $5::jsonb, $6, $7, $8::timestamptz)`,
        [
          actor.sub,
          actor.role,
          reviewId,
          input.resolutionNote,
          JSON.stringify({ decision: input.decision }),
          actor.correlationId,
          actor.traceId,
          nowIso,
        ],
      );

      return { reviewId, status: nextRevStatus };
    });

    this.onOutboxQueued?.();
    return out;
  }

  async recordAttendance(
    input: {
      applicationId: string;
      candidateId: string;
      centreCode: string;
      shiftCode: string;
      status: 'PRESENT' | 'ABSENT';
      source?: string;
    },
    actor: { correlationId: string; traceId: string },
  ) {
    const nowIso = this.clock.now().toISOString();
    const out = await withTransaction(this.pool, async (client) => {
      const res = await client.query(
        `INSERT INTO scanning.attendance_records (
          id, application_id, candidate_id, centre_code, shift_code, status, source, recorded_at, updated_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz)
         ON CONFLICT (application_id) DO UPDATE SET
           status = EXCLUDED.status,
           source = EXCLUDED.source,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          crypto.randomUUID(),
          input.applicationId,
          input.candidateId,
          input.centreCode,
          input.shiftCode,
          input.status,
          input.source ?? 'QR_GATE',
          nowIso,
        ],
      );

      await enqueueOutboxEvent(client, 'scanning', {
        aggregateType: 'AttendanceRecord',
        aggregateId: input.applicationId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: EVENT_TYPES.ATTENDANCE_RECORDED,
          schemaVersion: 1,
          occurredAt: nowIso,
          producer: 'evaluation-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `att:${input.applicationId}:${input.status}:${nowIso}`,
          payload: {
            applicationId: input.applicationId,
            candidateId: input.candidateId,
            centreCode: input.centreCode,
            shiftCode: input.shiftCode,
            status: input.status,
          },
        },
      });

      return res.rows[0];
    });
    this.onOutboxQueued?.();
    return out;
  }

  /**
   * 3-Way Attendance Reconciliation Cutoff Gate (Correction #6).
   */
  async reconcileShift(
    shiftCode: string,
    allocatedCount: number,
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    const nowIso = this.clock.now().toISOString();
    const out = await withTransaction(this.pool, async (client) => {
      const statsRes = await client.query<{
        present_cnt: string;
        absent_cnt: string;
        sheet_cnt: string;
        absent_with_sheet_cnt: string;
        open_review_cnt: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM scanning.attendance_records WHERE shift_code = $1 AND status = 'PRESENT') AS present_cnt,
           (SELECT COUNT(*)::text FROM scanning.attendance_records WHERE shift_code = $1 AND status = 'ABSENT') AS absent_cnt,
           (SELECT COUNT(*)::text FROM scanning.answer_sheets WHERE shift_code = $1 AND status = 'INGESTED') AS sheet_cnt,
           (SELECT COUNT(*)::text FROM scanning.answer_sheets s JOIN scanning.attendance_records a ON a.application_id = s.application_id WHERE s.shift_code = $1 AND a.status = 'ABSENT' AND s.status NOT IN ('REJECTED_INVALID', 'DUPLICATE_IGNORED')) AS absent_with_sheet_cnt,
           (SELECT COUNT(*)::text FROM scanning.manual_review_items m JOIN scanning.answer_sheets s ON s.id = m.sheet_id WHERE s.shift_code = $1 AND m.status = 'OPEN') AS open_review_cnt`,
        [shiftCode],
      );
      const row = statsRes.rows[0]!;
      const presentCount = Number(row.present_cnt);
      const absentCount = Number(row.absent_cnt);
      const sheetCount = Number(row.sheet_cnt);
      const absentWithSheetCount = Number(row.absent_with_sheet_cnt);
      const openReviewCount = Number(row.open_review_cnt);

      const evalResult = evaluateShiftReconciliation({
        allocatedCount,
        presentCount,
        absentCount,
        sheetCount,
        absentWithSheetCount,
        openReviewCount,
      });

      await client.query(
        `INSERT INTO scanning.shift_reconciliations (
          shift_code, allocated_count, present_count, absent_count, sheet_count,
          mismatch_count, state, notes, cutoff_at, finalized_at, finalized_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, $10::timestamptz, $11)
         ON CONFLICT (shift_code) DO UPDATE SET
           allocated_count = EXCLUDED.allocated_count,
           present_count = EXCLUDED.present_count,
           absent_count = EXCLUDED.absent_count,
           sheet_count = EXCLUDED.sheet_count,
           mismatch_count = EXCLUDED.mismatch_count,
           state = EXCLUDED.state,
           notes = EXCLUDED.notes,
           cutoff_at = EXCLUDED.cutoff_at,
           finalized_at = EXCLUDED.finalized_at,
           finalized_by = EXCLUDED.finalized_by`,
        [
          shiftCode,
          allocatedCount,
          presentCount,
          absentCount,
          sheetCount,
          evalResult.mismatchCount,
          evalResult.state,
          JSON.stringify(evalResult.reasons),
          nowIso,
          evalResult.state === 'RECONCILED_FINAL' ? nowIso : null,
          evalResult.state === 'RECONCILED_FINAL' ? actor.sub : null,
        ],
      );

      if (evalResult.state === 'RECONCILED_FINAL') {
        await enqueueOutboxEvent(client, 'scanning', {
          aggregateType: 'ShiftReconciliation',
          aggregateId: shiftCode,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.ATTENDANCE_SHIFT_RECONCILED,
            schemaVersion: 1,
            occurredAt: nowIso,
            producer: 'evaluation-service',
            correlationId: actor.correlationId,
            traceId: actor.traceId,
            idempotencyKey: `shift-reconciled:${shiftCode}:${nowIso}`,
            payload: {
              shiftCode,
              allocatedCount,
              presentCount,
              absentCount,
              sheetCount,
              state: 'RECONCILED_FINAL',
              finalizedAt: nowIso,
            },
          },
        });
      }

      return {
        shiftCode,
        allocatedCount,
        presentCount,
        absentCount,
        sheetCount,
        mismatchCount: evalResult.mismatchCount,
        state: evalResult.state,
        reasons: evalResult.reasons,
      };
    });

    this.onOutboxQueued?.();
    return out;
  }
}
