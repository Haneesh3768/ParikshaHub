import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool } from '@pariksha/database';
import { SystemClock } from '@pariksha/shared-config';
import { ScoringService } from '../../backend/services/evaluation-service/src/modules/scoring/service.js';

const SCORE_DB_URL =
  process.env.DATABASE_URL_SCORING ??
  'postgresql://svc_scoring:dev_score_change_me@localhost:5433/pariksha_hub?schema=scoring';

describe('Scenario 9 — Process 12,000 Objections & Refund Upheld Objections Exactly Once', () => {
  const pool = createPgPool(SCORE_DB_URL, 10);
  const clock = new SystemClock();
  const service = new ScoringService(pool, clock);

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

  it('processes 12,000 objections and guarantees exact-once refund outbox emission on repeat adjudication', async () => {
    const total = 12_000;
    const objections = Array.from({ length: total }, (_, idx) => {
      const qNum = (idx % 10) + 1;
      const appId = crypto.randomUUID();
      return {
        applicationId: appId,
        candidateId: crypto.randomUUID(),
        shiftCode: 'SHIFT-1',
        questionNumber: qNum,
        claimedOption: 'B',
        rationale: `Challenge for Q${qNum}`,
        feePaise: 5000,
        idempotencyKey: `obj-s9-${idx}`,
      };
    });

    const ins = await service.submitObjectionsBatch(objections);
    expect(ins.inserted).toBe(total);

    // Re-submitting duplicates must insert 0
    const dupIns = await service.submitObjectionsBatch(objections.slice(0, 500));
    expect(dupIns.inserted).toBe(0);

    // Uphold Q1 and Q2 -> 20% of 12,000 = 2,400 upheld, 9,600 rejected
    const actor = {
      sub: 'eval-officer',
      role: 'EVALUATION_OFFICER',
      correlationId: 's9',
      traceId: 's9',
    };
    const adj1 = await service.adjudicateObjectionsByQuestion(
      {
        shiftCode: 'SHIFT-1',
        upheldQuestions: [1, 2],
        decisionNote: 'Expert committee upheld Q1 & Q2',
      },
      actor,
    );
    expect(adj1.upheldCount).toBe(2_400);
    expect(adj1.rejectedCount).toBe(9_600);
    expect(adj1.refundEventsQueued).toBe(2_400);

    // Re-running adjudication must enqueue 0 additional refund events
    const adj2 = await service.adjudicateObjectionsByQuestion(
      { shiftCode: 'SHIFT-1', upheldQuestions: [1, 2], decisionNote: 'Retry' },
      actor,
    );
    expect(adj2.upheldCount).toBe(0);
    expect(adj2.refundEventsQueued).toBe(0);

    const outboxCnt = await pool.query<{ cnt: string; distinct_keys: string }>(
      `SELECT COUNT(*)::text AS cnt, COUNT(DISTINCT idempotency_key)::text AS distinct_keys
       FROM scoring.outbox_events WHERE event_type = 'objection.upheld'`,
    );
    expect(Number(outboxCnt.rows[0]?.cnt)).toBe(2_400);
    expect(Number(outboxCnt.rows[0]?.distinct_keys)).toBe(2_400);
  });
});
