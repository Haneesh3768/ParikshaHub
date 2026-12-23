import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool } from '@pariksha/database';
import { SystemClock } from '@pariksha/shared-config';
import { ResultService } from '../../backend/services/result-service/src/result-engine.js';

const RESULT_DB_URL =
  process.env.DATABASE_URL_RESULT ??
  'postgresql://svc_result:dev_result_change_me@localhost:5433/pariksha_hub?schema=result';

describe('Scenario 18 — Delete Merit List & Rebuild From History With Identical Results', () => {
  const pool = createPgPool(RESULT_DB_URL, 10);
  const clock = new SystemClock();
  const service = new ResultService(pool, clock);

  beforeAll(async () => {
    await truncateAsMigrator(`
      TRUNCATE TABLE
        result.result_read_models,
        result.merit_entries,
        result.score_history_snapshots,
        result.result_revisions,
        result.normalisation_rules,
        result.shift_reconciliation_gates,
        result.outbox_events,
        result.processed_events
      CASCADE
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('rebuilds deleted merit_entries and result_read_models with byte-for-byte identical meritHash', async () => {
    const scores = Array.from({ length: 100 }, (_, idx) => ({
      applicationId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      applicationNumber: `PH2026-S18-${String(idx + 1).padStart(4, '0')}`,
      shiftCode: idx % 2 === 0 ? 'SHIFT-1' : 'SHIFT-2',
      rawScore: 40 + (idx % 37) * 1.25,
      incorrectCount: idx % 10,
      answerKeyVersion: 2,
      submittedAtIso: new Date(Date.UTC(2026, 11, 1, 9, idx)).toISOString(),
      departmentCode: `DEPT-${String((idx % 5) + 1).padStart(2, '0')}`,
    }));

    const actor = { sub: 'exam-admin', role: 'EXAM_ADMIN', correlationId: 's18', traceId: 's18' };
    const draft = await service.createDraftRevision(
      { scores, targetMean: 50, targetStd: 10 },
      actor,
    );
    await service.recordShiftReconciled('SHIFT-1', 'RECONCILED_FINAL');
    await service.recordShiftReconciled('SHIFT-2', 'RECONCILED_FINAL');
    await service.publishRevision(draft.revisionId, ['SHIFT-1', 'SHIFT-2'], actor);

    const beforeRows = await pool.query<{
      rank: number;
      application_id: string;
      normalised_score: string;
    }>(
      `SELECT rank, application_id, normalised_score::text FROM result.merit_entries WHERE revision_id = $1::uuid ORDER BY rank ASC`,
      [draft.revisionId],
    );

    // Simulate total loss of derived merit & read model tables!
    await pool.query(`DELETE FROM result.merit_entries WHERE revision_id = $1::uuid`, [
      draft.revisionId,
    ]);
    await pool.query(`DELETE FROM result.result_read_models WHERE revision_id = $1::uuid`, [
      draft.revisionId,
    ]);

    const rebuilt = await service.rebuildMeritAndReadModel(draft.revisionId);
    expect(rebuilt.exactMatch).toBe(true);
    expect(rebuilt.rebuiltMeritHash).toBe(draft.meritHash);
    expect(rebuilt.rebuiltCount).toBe(100);

    const afterRows = await pool.query<{
      rank: number;
      application_id: string;
      normalised_score: string;
    }>(
      `SELECT rank, application_id, normalised_score::text FROM result.merit_entries WHERE revision_id = $1::uuid ORDER BY rank ASC`,
      [draft.revisionId],
    );
    expect(afterRows.rows).toEqual(beforeRows.rows);
  });
});
