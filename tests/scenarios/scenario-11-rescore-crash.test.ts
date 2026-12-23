import { truncateAsMigrator } from '../helpers/db-admin.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnswerKeyEntry } from '@pariksha/contracts';
import { createPgPool } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { ScoringWorkerProcessor } from '@pariksha/scoring-worker';
import { SystemClock } from '@pariksha/shared-config';
import { ScoringService } from '../../backend/services/evaluation-service/src/modules/scoring/service.js';

const SCORE_DB_URL =
  process.env.DATABASE_URL_SCORING ??
  'postgresql://svc_scoring:dev_score_change_me@localhost:5433/pariksha_hub?schema=scoring';

describe('Scenario 11 — Scoring Worker Crashes Halfway Through Re-Scoring & Recovers Cleanly', () => {
  const pool = createPgPool(SCORE_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-11', 'silent');
  const metrics = createServiceMetrics('scenario-11');
  const service = new ScoringService(pool, clock);
  const worker = new ScoringWorkerProcessor(pool, clock, logger, metrics);

  beforeAll(async () => {
    await truncateAsMigrator(`
      TRUNCATE TABLE
        scoring.objections,
        scoring.candidate_scores,
        scoring.scoring_jobs,
        scoring.sheet_projections,
        scoring.answer_key_versions,
        scoring.outbox_events,
        scoring.processed_events
      CASCADE
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('crashes halfway through checkpointed batches, resumes cleanly, and matches uninterrupted Merkle hash', async () => {
    // Full 300k scale via SCENARIO11_SCALE=FULL; default MEDIUM=20,000 for fast local verification
    const scale = (process.env.SCENARIO11_SCALE ?? 'MEDIUM').toUpperCase();
    const totalSheets = scale === 'FULL' ? 300_000 : 20_000;
    const batchSize = 5_000;
    const actor = {
      sub: 'eval-officer',
      role: 'EVALUATION_OFFICER',
      correlationId: 's11',
      traceId: 's11',
    };

    await service.seedSheetProjections({
      shiftCode: 'SHIFT-1',
      count: totalSheets,
      responsesTemplate: { '1': 'A', '2': 'B', '3': 'C', '4': 'D' },
      attendanceStatus: 'PRESENT',
    });

    const entries: AnswerKeyEntry[] = [
      { questionNumber: 1, correctOption: 'A', isDropped: false },
      { questionNumber: 2, correctOption: 'B', isDropped: false },
      { questionNumber: 3, correctOption: 'A', isDropped: false },
      { questionNumber: 4, correctOption: null, isDropped: true },
    ];
    const key = await service.publishAnswerKey(
      { shiftCode: 'SHIFT-1', keyType: 'REVISED', entries },
      actor,
    );

    const job = await service.createScoringJob(
      { shiftCode: 'SHIFT-1', answerKeyId: key.id, jobMode: 'RESCORE_REVISED_KEY' },
      actor,
    );

    // Crash halfway through (after 2 of 4 batches at MEDIUM)
    await expect(
      worker.processJob(job.jobId, { batchSize, simulateCrashAfterBatches: 2 }),
    ).rejects.toThrow(/SIMULATED_WORKER_CRASH/);

    const midRes = await pool.query<{ status: string; processed_count: number }>(
      `SELECT status, processed_count FROM scoring.scoring_jobs WHERE id = $1::uuid`,
      [job.jobId],
    );
    expect(midRes.rows[0]?.status).toBe('RUNNING');
    expect(midRes.rows[0]?.processed_count).toBe(10_000);

    // Resume from checkpoint to completion
    const resumed = await worker.processJob(job.jobId, { batchSize });
    expect(resumed.status).toBe('COMPLETED');
    expect(resumed.processedCount).toBe(totalSheets);

    // Verify exact active score count & zero duplicates
    const cntRes = await pool.query<{ active_cnt: string; distinct_apps: string }>(
      `SELECT COUNT(*)::text AS active_cnt, COUNT(DISTINCT application_id)::text AS distinct_apps
       FROM scoring.candidate_scores WHERE is_active = TRUE`,
    );
    expect(Number(cntRes.rows[0]?.active_cnt)).toBe(totalSheets);
    expect(Number(cntRes.rows[0]?.distinct_apps)).toBe(totalSheets);

    // Compare Merkle output hash against a fresh uninterrupted re-run
    const cleanJob = await service.createScoringJob(
      { shiftCode: 'SHIFT-1', answerKeyId: key.id, jobMode: 'RESCORE_REVISED_KEY' },
      actor,
    );
    const cleanRes = await worker.processJob(cleanJob.jobId, { batchSize });
    expect(cleanRes.outputHash).toBe(resumed.outputHash);
  }, 120_000);
});
