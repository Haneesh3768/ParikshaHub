import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_TYPES, type AnswerKeyEntry } from '@pariksha/contracts';
import { createPgPool, withTransaction } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { ScoringWorkerProcessor, handleScoringProjectionEvent } from '@pariksha/scoring-worker';
import { SystemClock } from '@pariksha/shared-config';
import { ScoringService } from '../../backend/services/evaluation-service/src/modules/scoring/service.js';

const SCORE_DB_URL =
  process.env.DATABASE_URL_SCORING ??
  'postgresql://svc_scoring:dev_score_change_me@localhost:5433/pariksha_hub?schema=scoring';

describe('Scenario 15 — Late & Out-of-Order Attendance Flags Absent Candidate Sheets', () => {
  const pool = createPgPool(SCORE_DB_URL, 10);
  const clock = new SystemClock();
  const logger = createLogger('scenario-15', 'silent');
  const metrics = createServiceMetrics('scenario-15');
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

  it('holds sheets arriving before attendance as PENDING_ATTENDANCE, then flips late ABSENT to FLAGGED_ABSENT', async () => {
    const appAbsent = crypto.randomUUID();
    const appPresent = crypto.randomUUID();
    const actor = {
      sub: 'eval-officer',
      role: 'EVALUATION_OFFICER',
      correlationId: 's15',
      traceId: 's15',
    };

    // Sheets arrive BEFORE attendance records
    await withTransaction(pool, async (client) => {
      await handleScoringProjectionEvent(
        client,
        EVENT_TYPES.SHEET_INGESTED,
        {
          sheetId: crypto.randomUUID(),
          sheetCode: 'S15-ABS',
          applicationId: appAbsent,
          candidateId: crypto.randomUUID(),
          shiftCode: 'SHIFT-1',
          imageObjectKey: 'sheets/s15-abs.png',
          imageSha256: crypto.randomBytes(32).toString('hex'),
          responses: { '1': 'A' },
        },
        clock,
      );
      await handleScoringProjectionEvent(
        client,
        EVENT_TYPES.SHEET_INGESTED,
        {
          sheetId: crypto.randomUUID(),
          sheetCode: 'S15-PRES',
          applicationId: appPresent,
          candidateId: crypto.randomUUID(),
          shiftCode: 'SHIFT-1',
          imageObjectKey: 'sheets/s15-pres.png',
          imageSha256: crypto.randomBytes(32).toString('hex'),
          responses: { '1': 'A' },
        },
        clock,
      );
    });

    const entries: AnswerKeyEntry[] = [{ questionNumber: 1, correctOption: 'A', isDropped: false }];
    const key = await service.publishAnswerKey(
      { shiftCode: 'SHIFT-1', keyType: 'PROVISIONAL', entries },
      actor,
    );
    const job = await service.createScoringJob(
      { shiftCode: 'SHIFT-1', answerKeyId: key.id, jobMode: 'INITIAL' },
      actor,
    );
    await worker.processJob(job.jobId);

    const preAtt = await pool.query<{ application_id: string; status: string }>(
      `SELECT application_id, status FROM scoring.candidate_scores WHERE is_active = TRUE`,
    );
    expect(preAtt.rows.every((r) => r.status === 'PENDING_ATTENDANCE')).toBe(true);

    // Late attendance arrives out of order: one ABSENT, one PRESENT
    await withTransaction(pool, async (client) => {
      await handleScoringProjectionEvent(
        client,
        EVENT_TYPES.ATTENDANCE_RECORDED,
        { applicationId: appAbsent, status: 'ABSENT' },
        clock,
      );
      await handleScoringProjectionEvent(
        client,
        EVENT_TYPES.ATTENDANCE_RECORDED,
        { applicationId: appPresent, status: 'PRESENT' },
        clock,
      );
    });

    const postAtt = await pool.query<{ application_id: string; status: string }>(
      `SELECT application_id, status FROM scoring.candidate_scores WHERE is_active = TRUE`,
    );
    const byApp = new Map(postAtt.rows.map((r) => [r.application_id, r.status]));
    expect(byApp.get(appAbsent)).toBe('FLAGGED_ABSENT');
    expect(byApp.get(appPresent)).toBe('SCORED');
  });
});
