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

describe('Scenario 10 — Revised Answer Key Changes 3 Answers & Drops 1 Question (+1 All Candidates)', () => {
  const pool = createPgPool(SCORE_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-10', 'silent');
  const metrics = createServiceMetrics('scenario-10');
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

  it('re-scores affected candidates accurately (+1 / -0.25 / 0 / +1 dropped) while keeping v1 history', async () => {
    const actor = {
      sub: 'eval-officer',
      role: 'EVALUATION_OFFICER',
      correlationId: 's10',
      traceId: 's10',
    };

    // Candidate responses: Q1=B, Q2=B, Q3=B, Q4=null(blank), Q5=A, Q6=C
    await service.seedSheetProjections({
      shiftCode: 'SHIFT-1',
      count: 50,
      responsesTemplate: { '1': 'B', '2': 'B', '3': 'B', '4': null, '5': 'A', '6': 'C' },
      attendanceStatus: 'PRESENT',
    });

    // Provisional key v1: Q1..Q6 all = 'A'
    // Candidate score under v1: Q1(-0.25), Q2(-0.25), Q3(-0.25), Q4(0), Q5(+1), Q6(-0.25) = 0.00
    const v1Entries: AnswerKeyEntry[] = [1, 2, 3, 4, 5, 6].map((q) => ({
      questionNumber: q,
      correctOption: 'A',
      isDropped: false,
    }));
    const keyV1 = await service.publishAnswerKey(
      { shiftCode: 'SHIFT-1', keyType: 'PROVISIONAL', entries: v1Entries },
      actor,
    );
    const job1 = await service.createScoringJob(
      { shiftCode: 'SHIFT-1', answerKeyId: keyV1.id, jobMode: 'INITIAL' },
      actor,
    );
    await worker.processJob(job1.jobId);

    const v1ScoreRes = await pool.query<{ raw_score: string }>(
      `SELECT raw_score::text FROM scoring.candidate_scores WHERE answer_key_version = 1 LIMIT 1`,
    );
    expect(v1ScoreRes.rows[0]?.raw_score).toBe('0.00');

    // Revised key v2: change Q1, Q2, Q3 -> 'B', drop Q4 (+1 for all including blank!)
    // Candidate score under v2: Q1(+1), Q2(+1), Q3(+1), Q4(+1 dropped), Q5(+1), Q6(-0.25) = 4.75
    const v2Entries: AnswerKeyEntry[] = [
      { questionNumber: 1, correctOption: 'B', isDropped: false },
      { questionNumber: 2, correctOption: 'B', isDropped: false },
      { questionNumber: 3, correctOption: 'B', isDropped: false },
      { questionNumber: 4, correctOption: null, isDropped: true },
      { questionNumber: 5, correctOption: 'A', isDropped: false },
      { questionNumber: 6, correctOption: 'A', isDropped: false },
    ];
    const keyV2 = await service.publishAnswerKey(
      {
        shiftCode: 'SHIFT-1',
        keyType: 'REVISED',
        entries: v2Entries,
        notes: '3 changed + 1 dropped',
      },
      actor,
    );
    const job2 = await service.createScoringJob(
      { shiftCode: 'SHIFT-1', answerKeyId: keyV2.id, jobMode: 'RESCORE_REVISED_KEY' },
      actor,
    );
    await worker.processJob(job2.jobId);

    const activeRes = await pool.query<{ raw_score: string; cnt: string }>(
      `SELECT raw_score::text, COUNT(*)::text AS cnt
       FROM scoring.candidate_scores
       WHERE is_active = TRUE AND answer_key_version = 2
       GROUP BY raw_score`,
    );
    expect(activeRes.rows).toEqual([{ raw_score: '4.75', cnt: '50' }]);

    const historyRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM scoring.candidate_scores WHERE is_active = FALSE AND answer_key_version = 1`,
    );
    expect(Number(historyRes.rows[0]?.cnt)).toBe(50);
  });
});
