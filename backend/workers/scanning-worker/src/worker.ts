import crypto from 'node:crypto';
import { EVENT_TYPES, validateSheetImageBytes } from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withAdvisoryLock,
  withTransaction,
  type Pool,
} from '@pariksha/database';
import type { Logger, ServiceMetrics } from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';
import type { SheetObjectStorage } from './storage.js';

export interface ProcessBatchResult {
  batchId: string;
  status: 'COMPLETED' | 'COMPLETED_WITH_REVIEW';
  ingestedCount: number;
  unreadableReviewCount: number;
  corruptReviewCount: number;
  flaggedAbsentCount: number;
}

export class ScanningWorkerProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly storage: SheetObjectStorage,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics?: ServiceMetrics,
  ) {}

  async processBatch(batchId: string): Promise<ProcessBatchResult> {
    return withAdvisoryLock(
      this.pool,
      `scanning:batch:${batchId}`,
      () => this.executeBatchLocked(batchId),
      { waitMs: 2_000 },
    );
  }

  private async executeBatchLocked(batchId: string): Promise<ProcessBatchResult> {
    await this.pool.query(
      `UPDATE scanning.scanning_batches SET status = 'PROCESSING' WHERE id = $1::uuid`,
      [batchId],
    );

    let ingestedCount = 0;
    let unreadableReviewCount = 0;
    let corruptReviewCount = 0;
    let flaggedAbsentCount = 0;

    let lastSheetCode = '';
    while (true) {
      const sheetsRes = await this.pool.query<{
        id: string;
        sheet_code: string;
        application_id: string;
        candidate_id: string;
        shift_code: string;
        image_object_key: string;
        image_sha256: string;
        responses_json: Record<string, string | null> | null;
        omr_confidence: number | null;
      }>(
        `SELECT id, sheet_code, application_id, candidate_id, shift_code,
                image_object_key, image_sha256, responses_json, omr_confidence
         FROM scanning.answer_sheets
         WHERE batch_id = $1::uuid AND status = 'PENDING_INGEST' AND sheet_code > $2
         ORDER BY sheet_code ASC
         LIMIT 1000`,
        [batchId, lastSheetCode],
      );
      if (sheetsRes.rows.length === 0) break;
      for (const sheet of sheetsRes.rows) {
        lastSheetCode = sheet.sheet_code;
        const now = this.clock.now();
        const nowIso = now.toISOString();

        // Strict per-sheet fault isolation (Scenarios 8 & 16): one bad image NEVER blocks the batch
        try {
          const bytes = await this.storage.download(sheet.image_object_key);
          const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
          if (sheet.image_sha256 && actualSha !== sheet.image_sha256) {
            await this.routeToManualReview(
              sheet.id,
              batchId,
              'CORRUPT_REVIEW',
              'CORRUPT_IMAGE',
              `SHA-256 mismatch (expected ${sheet.image_sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
              nowIso,
            );
            corruptReviewCount += 1;
            continue;
          }
          const validation = validateSheetImageBytes(bytes);

          if (!validation.valid) {
            await this.routeToManualReview(
              sheet.id,
              batchId,
              'CORRUPT_REVIEW',
              'CORRUPT_IMAGE',
              `Image validation failed: ${validation.reason}`,
              nowIso,
            );
            corruptReviewCount += 1;
            continue;
          }

          const confidence = sheet.omr_confidence ?? 0;
          if (!sheet.responses_json || confidence < 0.7) {
            await this.routeToManualReview(
              sheet.id,
              batchId,
              'UNREADABLE_REVIEW',
              'UNREADABLE_OMR',
              `Low OMR confidence (${confidence.toFixed(2)}) or unreadable bubble marks.`,
              nowIso,
            );
            unreadableReviewCount += 1;
            continue;
          }

          const attRes = await this.pool.query<{ status: string }>(
            `SELECT status FROM scanning.attendance_records WHERE application_id = $1::uuid`,
            [sheet.application_id],
          );
          if (attRes.rows[0]?.status === 'ABSENT') {
            await this.routeToManualReview(
              sheet.id,
              batchId,
              'FLAGGED_ABSENT',
              'ATTENDANCE_MISMATCH',
              'Answer sheet uploaded for candidate marked ABSENT.',
              nowIso,
            );
            flaggedAbsentCount += 1;
            continue;
          }

          await withTransaction(this.pool, async (client) => {
            await client.query(
              `UPDATE scanning.answer_sheets
             SET status = 'INGESTED',
                 mime_type = $2,
                 ingested_at = $3::timestamptz,
                 error_reason = NULL
             WHERE id = $1::uuid`,
              [sheet.id, validation.detectedType, nowIso],
            );

            await enqueueOutboxEvent(client, 'scanning', {
              aggregateType: 'AnswerSheet',
              aggregateId: sheet.id,
              envelope: {
                eventId: crypto.randomUUID(),
                eventType: EVENT_TYPES.SHEET_INGESTED,
                schemaVersion: 1,
                occurredAt: nowIso,
                producer: 'scanning-worker',
                correlationId: batchId,
                traceId: batchId,
                idempotencyKey: `sheet-ingested:${sheet.image_sha256}`,
                payload: {
                  sheetId: sheet.id,
                  sheetCode: sheet.sheet_code,
                  batchId,
                  applicationId: sheet.application_id,
                  candidateId: sheet.candidate_id,
                  shiftCode: sheet.shift_code,
                  imageObjectKey: sheet.image_object_key,
                  imageSha256: sheet.image_sha256,
                  responses: sheet.responses_json,
                },
              },
            });
          });

          ingestedCount += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const errorCode =
            typeof err === 'object' && err !== null && 'code' in err
              ? String((err as { code?: unknown }).code ?? '')
              : '';
          const httpStatus =
            typeof err === 'object' && err !== null && '$metadata' in err
              ? Number(
                  (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ??
                    0,
                )
              : 0;
          const retryable =
            httpStatus >= 500 ||
            httpStatus === 429 ||
            /^(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENOTFOUND|EPIPE|UND_ERR_.*|57P01|40P01|08006)$/.test(
              errorCode,
            ) ||
            (err instanceof Error &&
              /timeout|throttl|temporar|SlowDown|ServiceUnavailable/i.test(err.name));
          if (retryable) {
            await this.pool.query(
              `UPDATE scanning.scanning_batches SET status = 'PENDING_INGEST' WHERE id = $1::uuid`,
              [batchId],
            );
            this.logger.warn(
              { sheetId: sheet.id, err: msg },
              'Transient sheet storage failure; batch will retry',
            );
            throw err;
          }
          this.logger.warn({ sheetId: sheet.id, err: msg }, 'Sheet isolated to manual review');
          await this.routeToManualReview(
            sheet.id,
            batchId,
            'CORRUPT_REVIEW',
            'CORRUPT_IMAGE',
            `Worker exception isolated: ${msg}`,
            nowIso,
          );
          corruptReviewCount += 1;
        }
      }
    }

    const dbIssueRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM scanning.answer_sheets
       WHERE batch_id = $1::uuid AND status IN ('UNREADABLE_REVIEW', 'CORRUPT_REVIEW', 'FLAGGED_ABSENT')`,
      [batchId],
    );
    const persistedIssues = Number(dbIssueRes.rows[0]?.cnt ?? 0);
    const totalIssues = Math.max(
      persistedIssues,
      unreadableReviewCount + corruptReviewCount + flaggedAbsentCount,
    );
    const finalStatus = totalIssues > 0 ? 'COMPLETED_WITH_REVIEW' : 'COMPLETED';
    await this.pool.query(
      `UPDATE scanning.scanning_batches
       SET status = $2,
           completed_at = $3::timestamptz
       WHERE id = $1::uuid`,
      [batchId, finalStatus, this.clock.now().toISOString()],
    );

    this.metrics?.eventsProcessedTotal.inc({
      service: 'scanning-worker',
      event_type: 'scanning.batch.ingest_requested',
      outcome: 'processed',
    });

    return {
      batchId,
      status: finalStatus,
      ingestedCount,
      unreadableReviewCount,
      corruptReviewCount,
      flaggedAbsentCount,
    };
  }

  private async routeToManualReview(
    sheetId: string,
    batchId: string,
    sheetStatus: 'UNREADABLE_REVIEW' | 'CORRUPT_REVIEW' | 'FLAGGED_ABSENT',
    reason: 'UNREADABLE_OMR' | 'CORRUPT_IMAGE' | 'ATTENDANCE_MISMATCH',
    details: string,
    nowIso: string,
  ): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE scanning.answer_sheets
         SET status = $2,
             error_reason = $3
         WHERE id = $1::uuid`,
        [sheetId, sheetStatus, details],
      );

      await client.query(
        `INSERT INTO scanning.manual_review_items (
          id, sheet_id, batch_id, reason, details, status, created_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'OPEN', $6::timestamptz)
         ON CONFLICT (sheet_id) DO NOTHING`,
        [crypto.randomUUID(), sheetId, batchId, reason, details, nowIso],
      );
    });
  }
}
