import crypto from 'node:crypto';
import {
  EVENT_TYPES,
  calculateRawScore,
  type AnswerKeyEntry,
  type QuestionOption,
} from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withAdvisoryLock,
  withTransaction,
  type Pool,
} from '@pariksha/database';
import type { Logger, ServiceMetrics } from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';

export interface ProcessScoringJobOptions {
  batchSize?: number;
  simulateCrashAfterBatches?: number;
}

export interface ProcessScoringJobResult {
  jobId: string;
  status: 'COMPLETED';
  processedCount: number;
  flaggedAbsentCount: number;
  outputHash: string;
  batchesExecutedInCall: number;
}

export class ScoringWorkerProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics?: ServiceMetrics,
  ) {}

  async processJob(
    jobId: string,
    options?: ProcessScoringJobOptions,
  ): Promise<ProcessScoringJobResult> {
    const jobMetaRes = await this.pool.query<{ shift_code: string }>(
      `SELECT shift_code FROM scoring.scoring_jobs WHERE id = $1::uuid`,
      [jobId],
    );
    const shiftCode = jobMetaRes.rows[0]?.shift_code;
    if (!shiftCode) {
      throw new Error(`ScoringJob ${jobId} not found.`);
    }
    return withAdvisoryLock(
      this.pool,
      `scoring:shift:${shiftCode}`,
      () => this.executeJobLocked(jobId, options),
      { waitMs: 5_000 },
    );
  }

  private async executeJobLocked(
    jobId: string,
    options?: ProcessScoringJobOptions,
  ): Promise<ProcessScoringJobResult> {
    const batchSize = options?.batchSize ?? 5_000;

    const jobRes = await this.pool.query<{
      id: string;
      shift_code: string;
      answer_key_id: string;
      answer_key_version: number;
      scoring_version: number;
      status: string;
      total_sheets: number;
      last_seq_cursor: string;
      processed_count: number;
      flagged_absent_count: number;
      output_hash: string | null;
    }>(`SELECT * FROM scoring.scoring_jobs WHERE id = $1::uuid`, [jobId]);

    const job = jobRes.rows[0];
    if (!job) {
      throw new Error(`ScoringJob ${jobId} not found.`);
    }
    if (job.status === 'COMPLETED' && job.output_hash) {
      return {
        jobId,
        status: 'COMPLETED',
        processedCount: job.processed_count,
        flaggedAbsentCount: job.flagged_absent_count,
        outputHash: job.output_hash,
        batchesExecutedInCall: 0,
      };
    }

    const keyRes = await this.pool.query<{ entries_json: AnswerKeyEntry[] }>(
      `SELECT entries_json FROM scoring.answer_key_versions WHERE id = $1::uuid`,
      [job.answer_key_id],
    );
    const keyEntries = keyRes.rows[0]?.entries_json;
    if (!keyEntries || !Array.isArray(keyEntries) || keyEntries.length === 0) {
      throw new Error(`AnswerKeyVersion ${job.answer_key_id} has empty entries.`);
    }

    await this.pool.query(
      `UPDATE scoring.scoring_jobs SET status = 'RUNNING', error_message = NULL WHERE id = $1::uuid`,
      [jobId],
    );

    let seqCursor = BigInt(job.last_seq_cursor);
    let batchesExecuted = 0;

    try {
      while (true) {
        const sheetsRes = await this.pool.query<{
          seq_index: string;
          sheet_id: string;
          application_id: string;
          candidate_id: string;
          image_sha256: string;
          responses_json: Record<string, QuestionOption | null>;
          attendance_status: string;
        }>(
          `SELECT seq_index, sheet_id, application_id, candidate_id, image_sha256, responses_json, attendance_status
           FROM scoring.sheet_projections
           WHERE shift_code = $1 AND seq_index > $2::bigint
           ORDER BY seq_index ASC
           LIMIT $3`,
          [job.shift_code, seqCursor.toString(), batchSize],
        );

        if (sheetsRes.rows.length === 0) {
          break;
        }

        const nowIso = this.clock.now().toISOString();
        const len = sheetsRes.rows.length;
        const ids: string[] = new Array(len);
        const appIds: string[] = new Array(len);
        const candIds: string[] = new Array(len);
        const sheetIds: string[] = new Array(len);
        const shas: string[] = new Array(len);
        const qps: number[] = new Array(len);
        const raws: string[] = new Array(len);
        const corrects: number[] = new Array(len);
        const incorrects: number[] = new Array(len);
        const blanks: number[] = new Array(len);
        const droppeds: number[] = new Array(len);
        const statuses: string[] = new Array(len);

        let batchFlaggedAbsent = 0;

        for (let i = 0; i < len; i += 1) {
          const s = sheetsRes.rows[i]!;
          const respMap = new Map<number, QuestionOption | null>();
          const rawObj = s.responses_json ?? {};
          for (const [qStr, opt] of Object.entries(rawObj)) {
            respMap.set(Number(qStr), opt ?? null);
          }

          const score = calculateRawScore(keyEntries, respMap);
          const scoreStatus =
            s.attendance_status === 'ABSENT'
              ? 'FLAGGED_ABSENT'
              : s.attendance_status === 'PRESENT'
                ? 'SCORED'
                : 'PENDING_ATTENDANCE';

          if (scoreStatus === 'FLAGGED_ABSENT') {
            batchFlaggedAbsent += 1;
          }

          ids[i] = crypto.randomUUID();
          appIds[i] = s.application_id;
          candIds[i] = s.candidate_id;
          sheetIds[i] = s.sheet_id;
          shas[i] = s.image_sha256;
          qps[i] = Math.round(score.rawScore * 4);
          raws[i] = score.rawScoreFixed;
          corrects[i] = score.correctCount;
          incorrects[i] = score.incorrectCount;
          blanks[i] = score.blankCount;
          droppeds[i] = score.droppedCount;
          statuses[i] = scoreStatus;
        }

        const nextCursor = BigInt(sheetsRes.rows[len - 1]!.seq_index);

        await withTransaction(this.pool, async (client) => {
          // Deactivate previous active scores for this batch while preserving immutable history
          await client.query(
            `UPDATE scoring.candidate_scores
             SET is_active = FALSE
             WHERE application_id = ANY($1::uuid[]) AND is_active = TRUE`,
            [appIds],
          );

          await client.query(
            `INSERT INTO scoring.candidate_scores (
              id, application_id, candidate_id, sheet_id, sheet_sha256, shift_code,
              answer_key_id, answer_key_version, scoring_version,
              quarter_points, raw_score, correct_count, incorrect_count, blank_count, dropped_count,
              status, is_active, scored_at
             )
             SELECT
               t.id, t.aid, t.cid, t.sid, t.sha, $12,
               $13::uuid, $14, $15,
               t.qp, t.raw::numeric(6,2), t.cor, t.inc, t.blk, t.drp,
               t.st, TRUE, $16::timestamptz
             FROM UNNEST(
               $1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[],
               $6::int[], $7::text[], $8::int[], $9::int[], $10::int[], $11::int[], $17::text[]
             ) AS t(id, aid, cid, sid, sha, qp, raw, cor, inc, blk, drp, st)
             ON CONFLICT (application_id, answer_key_version, scoring_version) DO UPDATE SET
               is_active = TRUE,
               candidate_id = EXCLUDED.candidate_id,
               sheet_id = EXCLUDED.sheet_id,
               sheet_sha256 = EXCLUDED.sheet_sha256,
               shift_code = EXCLUDED.shift_code,
               answer_key_id = EXCLUDED.answer_key_id,
               quarter_points = EXCLUDED.quarter_points,
               raw_score = EXCLUDED.raw_score,
               correct_count = EXCLUDED.correct_count,
               incorrect_count = EXCLUDED.incorrect_count,
               blank_count = EXCLUDED.blank_count,
               dropped_count = EXCLUDED.dropped_count,
               status = EXCLUDED.status,
               scored_at = EXCLUDED.scored_at`,
            [
              ids,
              appIds,
              candIds,
              sheetIds,
              shas,
              qps,
              raws,
              corrects,
              incorrects,
              blanks,
              droppeds,
              job.shift_code,
              job.answer_key_id,
              job.answer_key_version,
              job.scoring_version,
              nowIso,
              statuses,
            ],
          );

          await client.query(
            `UPDATE scoring.scoring_jobs
             SET last_seq_cursor = $2::bigint,
                 processed_count = processed_count + $3,
                 flagged_absent_count = flagged_absent_count + $4
             WHERE id = $1::uuid`,
            [jobId, nextCursor.toString(), len, batchFlaggedAbsent],
          );
        });

        seqCursor = nextCursor;
        batchesExecuted += 1;

        if (
          options?.simulateCrashAfterBatches !== undefined &&
          batchesExecuted >= options.simulateCrashAfterBatches
        ) {
          throw new Error(
            `SIMULATED_WORKER_CRASH: scoring-worker terminated after ${batchesExecuted} batches (cursor=${seqCursor.toString()}).`,
          );
        }
      }

      // Compute deterministic 128-bucket SQL Merkle hash over active shift scores
      const completed = await withTransaction(this.pool, async (client) => {
        const bucketRes = await client.query<{ bucket: number; bhash: string }>(
          `SELECT bucket,
                  md5(string_agg(
                    application_id::text || '|' || quarter_points::text || '|' || answer_key_version::text || '|' || status,
                    E'\\n' ORDER BY application_id ASC
                  )) AS bhash
           FROM (
             SELECT application_id, quarter_points, answer_key_version, status,
                    (abs(hashtext(application_id::text)) % 128)::int AS bucket
             FROM scoring.candidate_scores
             WHERE shift_code = $1 AND is_active = TRUE
           ) sub
           GROUP BY bucket
           ORDER BY bucket ASC`,
          [job.shift_code],
        );

        const hasher = crypto.createHash('sha256');
        for (const b of bucketRes.rows) {
          hasher.update(`${b.bucket}:${b.bhash}\n`);
        }
        const outputHash = hasher.digest('hex');
        const nowIso = this.clock.now().toISOString();

        const updRes = await client.query<{
          processed_count: number;
          flagged_absent_count: number;
        }>(
          `UPDATE scoring.scoring_jobs
           SET status = 'COMPLETED',
               output_hash = $2,
               completed_at = $3::timestamptz
           WHERE id = $1::uuid
           RETURNING processed_count, flagged_absent_count`,
          [jobId, outputHash, nowIso],
        );

        const processedCount = updRes.rows[0]?.processed_count ?? 0;
        const flaggedAbsentCount = updRes.rows[0]?.flagged_absent_count ?? 0;

        await enqueueOutboxEvent(client, 'scoring', {
          aggregateType: 'ScoringJob',
          aggregateId: jobId,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.SCORES_FINALIZED,
            schemaVersion: 1,
            occurredAt: nowIso,
            producer: 'scoring-worker',
            correlationId: jobId,
            traceId: jobId,
            idempotencyKey: `scores-final:${job.shift_code}:k${job.answer_key_version}:s${job.scoring_version}`,
            payload: {
              jobId,
              shiftCode: job.shift_code,
              answerKeyVersion: job.answer_key_version,
              scoringVersion: job.scoring_version,
              processedCount,
              flaggedAbsentCount,
              outputHash,
            },
          },
        });

        return { processedCount, flaggedAbsentCount, outputHash };
      });

      this.metrics?.eventsProcessedTotal.inc({
        service: 'scoring-worker',
        event_type: 'scoring.job.requested',
        outcome: 'processed',
      });

      return {
        jobId,
        status: 'COMPLETED',
        processedCount: completed.processedCount,
        flaggedAbsentCount: completed.flaggedAbsentCount,
        outputHash: completed.outputHash,
        batchesExecutedInCall: batchesExecuted,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.startsWith('SIMULATED_WORKER_CRASH:')) {
        await this.pool.query(
          `UPDATE scoring.scoring_jobs SET status = 'FAILED', error_message = $2 WHERE id = $1::uuid`,
          [jobId, msg],
        );
      }
      throw err;
    }
  }
}
