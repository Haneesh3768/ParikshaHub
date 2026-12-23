import { truncateAsMigrator } from '../helpers/db-admin.js';
import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool } from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';
import { ResultService } from '../../backend/services/result-service/src/result-engine.js';

const RESULT_DB_URL =
  process.env.DATABASE_URL_RESULT ??
  'postgresql://svc_result:dev_result_change_me@localhost:5433/pariksha_hub?schema=result';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://:dev_redis_change_me@localhost:6379';

describe('Scenario 12 — Scheduled Publication Gate & Independent Result Lookups', () => {
  const pool = createPgPool(RESULT_DB_URL, 10);
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const publishAtIso = '2027-02-01T10:00:00.000Z';
  const beforeClock: Clock = { now: () => new Date('2027-02-01T09:59:00.000Z') };
  const exactClock: Clock = { now: () => new Date(publishAtIso) };

  beforeAll(async () => {
    await redis.connect().catch(() => undefined);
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
    await Promise.allSettled([redis.quit(), pool.end()]);
  });

  it('blocks pre-reconciliation & pre-schedule visibility, publishes at exact minute, and serves lookups independently of scoring & Redis', async () => {
    const candId = crypto.randomUUID();
    const actor = { sub: 'exam-admin', role: 'EXAM_ADMIN', correlationId: 's12', traceId: 's12' };
    const preService = new ResultService(pool, beforeClock, redis);

    const draft = await preService.createDraftRevision(
      {
        scheduledPublishAtIso: publishAtIso,
        scores: [
          {
            applicationId: crypto.randomUUID(),
            candidateId: candId,
            applicationNumber: 'PH2026-S12-01',
            shiftCode: 'SHIFT-1',
            rawScore: 88.25,
            incorrectCount: 3,
            answerKeyVersion: 2,
            submittedAtIso: '2026-12-01T10:00:00.000Z',
            departmentCode: 'DEPT-04',
          },
        ],
      },
      actor,
    );

    // Gate 1: Unreconciled shift blocks publication (409)
    await expect(
      preService.publishRevision(draft.revisionId, ['SHIFT-1'], actor),
    ).rejects.toMatchObject({
      code: 'ATTENDANCE_NOT_RECONCILED',
      status: 409,
    });

    await preService.recordShiftReconciled('SHIFT-1', 'RECONCILED_FINAL');

    // Gate 2: 1 minute BEFORE scheduledPublishAt blocks publication (403) & hides lookup (404)
    await expect(
      preService.publishRevision(draft.revisionId, ['SHIFT-1'], actor),
    ).rejects.toMatchObject({
      code: 'BEFORE_SCHEDULED_PUBLICATION',
      status: 403,
    });
    await expect(preService.getCandidateResult(candId)).rejects.toMatchObject({
      code: 'RESULT_NOT_PUBLISHED',
      status: 404,
    });

    // Advance clock to EXACT scheduled minute -> publishes cleanly!
    const liveService = new ResultService(pool, exactClock, redis);
    const pub = await liveService.publishRevision(draft.revisionId, ['SHIFT-1'], actor);
    expect(pub.status).toBe('PUBLISHED');

    // Lookup 1 populates Redis from PostgreSQL
    const r1 = await liveService.getCandidateResult(candId);
    expect(r1.source).toBe('POSTGRESQL');
    expect(r1.rank).toBe(1);

    // Lookup 2 hits Redis cache-aside
    const r2 = await liveService.getCandidateResult(candId);
    expect(r2.source).toBe('REDIS_CACHE');
    expect(r2.rawScore).toBe(88.25);

    // Flush revision-versioned Redis key -> lookup seamlessly falls back to PostgreSQL (independent of scoring!)
    await redis.del(`result:rev:1:cand:${candId}`).catch(() => undefined);
    const r3 = await liveService.getCandidateResult(candId);
    expect(r3.source).toBe('POSTGRESQL');
    expect(r3.rank).toBe(1);
  });
});
