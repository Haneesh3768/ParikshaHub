import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import {
  EVENT_TYPES,
  computeNormalisedMeritList,
  type NormalisableScoreRow,
} from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';

export class ResultDomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export class ResultService {
  constructor(
    private readonly pool: Pool,
    private readonly clock: Clock,
    private readonly redis?: Redis | null,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async recordShiftReconciled(
    shiftCode: string,
    state: string,
    finalizedAtIso?: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO result.shift_reconciliation_gates (shift_code, state, finalized_at)
       VALUES ($1, $2, $3::timestamptz)
       ON CONFLICT (shift_code) DO UPDATE SET
         state = EXCLUDED.state,
         finalized_at = EXCLUDED.finalized_at`,
      [shiftCode, state, finalizedAtIso ?? this.clock.now().toISOString()],
    );
  }

  /**
   * Freezes score snapshots, creates a versioned normalisation rule & ResultRevision,
   * computes deterministic merit list, and builds hidden read models (is_latest_visible = FALSE).
   */
  async createDraftRevision(
    input: {
      scores: NormalisableScoreRow[];
      targetMean?: number;
      targetStd?: number;
      scheduledPublishAtIso?: string | null;
      notes?: string;
    },
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    if (input.scores.length === 0) {
      throw new ResultDomainError(400, 'EMPTY_SCORES', 'At least one score snapshot is required.');
    }
    const targetMean = input.targetMean ?? 50;
    const targetStd = input.targetStd ?? 10;
    const nowIso = this.clock.now().toISOString();

    return withTransaction(this.pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(7107001)`);
      const ruleVerRes = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(version), 0)::int AS max_ver FROM result.normalisation_rules`,
      );
      const normVer = (ruleVerRes.rows[0]?.max_ver ?? 0) + 1;
      const ruleId = crypto.randomUUID();

      await client.query(
        `INSERT INTO result.normalisation_rules (id, version, method, target_mean, target_std, notes, created_at)
         VALUES ($1::uuid, $2, 'Z_SCORE_SHIFT', $3, $4, $5, $6::timestamptz)`,
        [ruleId, normVer, targetMean, targetStd, input.notes ?? null, nowIso],
      );

      const revVerRes = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(revision_number), 0)::int AS max_ver FROM result.result_revisions`,
      );
      const revisionNumber = (revVerRes.rows[0]?.max_ver ?? 0) + 1;
      const revisionId = crypto.randomUUID();

      const computed = computeNormalisedMeritList(input.scores, {
        version: normVer,
        targetMean,
        targetStd,
      });

      await client.query(
        `INSERT INTO result.result_revisions (
          id, revision_number, normalisation_rule_id, normalisation_ver, status,
          scheduled_publish_at, merit_hash, shift_stats_json, total_candidates, notes, created_at
         ) VALUES ($1::uuid, $2, $3::uuid, $4, 'DRAFT', $5::timestamptz, $6, $7::jsonb, $8, $9, $10::timestamptz)`,
        [
          revisionId,
          revisionNumber,
          ruleId,
          normVer,
          input.scheduledPublishAtIso ?? null,
          computed.meritHash,
          JSON.stringify(computed.shiftStats),
          computed.ranked.length,
          input.notes ?? null,
          nowIso,
        ],
      );

      // Persist immutable score snapshots (enables Scenario 18 delete & rebuild!)
      const snapIds = input.scores.map(() => crypto.randomUUID());
      const revIds = input.scores.map(() => revisionId);
      const appIds = input.scores.map((s) => s.applicationId);
      const candIds = input.scores.map((s) => s.candidateId);
      const appNos = input.scores.map((s) => s.applicationNumber);
      const shifts = input.scores.map((s) => s.shiftCode);
      const depts = input.scores.map((s) => s.departmentCode ?? 'DEPT-01');
      const raws = input.scores.map((s) => s.rawScore.toFixed(2));
      const incs = input.scores.map((s) => s.incorrectCount);
      const kvers = input.scores.map((s) => s.answerKeyVersion);
      const subs = input.scores.map((s) => s.submittedAtIso);

      await client.query(
        `INSERT INTO result.score_history_snapshots (
          id, revision_id, application_id, candidate_id, application_no,
          shift_code, department_code, raw_score, incorrect_count, answer_key_version, submitted_at
         )
         SELECT t.id, t.rid, t.aid, t.cid, t.ano, t.sh, t.dp, t.raw::numeric(6,2), t.inc, t.kv, t.sub::timestamptz
         FROM UNNEST(
           $1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[],
           $6::text[], $7::text[], $8::text[], $9::int[], $10::int[], $11::text[]
         ) AS t(id, rid, aid, cid, ano, sh, dp, raw, inc, kv, sub)`,
        [snapIds, revIds, appIds, candIds, appNos, shifts, depts, raws, incs, kvers, subs],
      );

      await this.writeMeritAndReadModels(
        client,
        revisionId,
        revisionNumber,
        normVer,
        computed.ranked,
        false,
        nowIso,
      );

      await client.query(
        `INSERT INTO result.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, reason, correlation_id, trace_id, occurred_at
         ) VALUES ($1, $2, 'RESULT_REVISION_DRAFTED', 'ResultRevision', $3, $4::jsonb, $5, $6, $7, $8::timestamptz)`,
        [
          actor.sub,
          actor.role,
          revisionId,
          JSON.stringify({
            revisionNumber,
            meritHash: computed.meritHash,
            totalCandidates: computed.ranked.length,
          }),
          input.notes ?? null,
          actor.correlationId,
          actor.traceId,
          nowIso,
        ],
      );

      return {
        revisionId,
        revisionNumber,
        normalisationVersion: normVer,
        meritHash: computed.meritHash,
        totalCandidates: computed.ranked.length,
        shiftStats: computed.shiftStats,
      };
    });
  }

  /**
   * Publishes a ResultRevision ONLY when:
   *  1) All required shifts are RECONCILED_FINAL (Correction #6)
   *  2) clock.now() >= scheduledPublishAt (Scenario 12 exact-minute gate)
   */
  async publishRevision(
    revisionId: string,
    requiredShifts: string[],
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    const now = this.clock.now();
    const nowIso = now.toISOString();

    const out = await withTransaction(this.pool, async (client) => {
      const revRes = await client.query<{
        id: string;
        revision_number: number;
        status: string;
        scheduled_publish_at: Date | null;
        merit_hash: string;
        total_candidates: number;
      }>(`SELECT * FROM result.result_revisions WHERE id = $1::uuid FOR UPDATE`, [revisionId]);
      const rev = revRes.rows[0];
      if (!rev) {
        throw new ResultDomainError(404, 'REVISION_NOT_FOUND', 'Result revision not found.');
      }
      if (rev.status === 'PUBLISHED') {
        return {
          revisionId,
          revisionNumber: rev.revision_number,
          status: 'PUBLISHED' as const,
          alreadyPublished: true,
        };
      }
      if (rev.status === 'SUPERSEDED') {
        throw new ResultDomainError(
          409,
          'REVISION_SUPERSEDED',
          'Superseded revisions cannot be re-published; draft a new revision instead.',
        );
      }

      if (requiredShifts.length > 0) {
        const gatesRes = await client.query<{ shift_code: string; state: string }>(
          `SELECT shift_code, state FROM result.shift_reconciliation_gates WHERE shift_code = ANY($1::text[])`,
          [requiredShifts],
        );
        const byShift = new Map(gatesRes.rows.map((r) => [r.shift_code, r.state]));
        const unreconciled = requiredShifts.filter((s) => byShift.get(s) !== 'RECONCILED_FINAL');
        if (unreconciled.length > 0) {
          throw new ResultDomainError(
            409,
            'ATTENDANCE_NOT_RECONCILED',
            `Cannot publish results until shifts are RECONCILED_FINAL: ${unreconciled.join(', ')}`,
            { unreconciledShifts: unreconciled },
          );
        }
      }

      if (rev.scheduled_publish_at && now.getTime() < rev.scheduled_publish_at.getTime()) {
        throw new ResultDomainError(
          403,
          'BEFORE_SCHEDULED_PUBLICATION',
          `Results cannot be published before ${rev.scheduled_publish_at.toISOString()}.`,
          { scheduledPublishAt: rev.scheduled_publish_at.toISOString(), serverTime: nowIso },
        );
      }

      // Supersede previous PUBLISHED revision (immutable history preserved!)
      await client.query(
        `UPDATE result.result_revisions SET status = 'SUPERSEDED' WHERE status = 'PUBLISHED' AND id <> $1::uuid`,
        [revisionId],
      );
      await client.query(
        `UPDATE result.result_read_models SET is_latest_visible = FALSE WHERE is_latest_visible = TRUE AND revision_id <> $1::uuid`,
        [revisionId],
      );

      await client.query(
        `UPDATE result.result_revisions SET status = 'PUBLISHED', published_at = $2::timestamptz WHERE id = $1::uuid`,
        [revisionId, nowIso],
      );
      await client.query(
        `UPDATE result.result_read_models SET is_latest_visible = TRUE, updated_at = $2::timestamptz WHERE revision_id = $1::uuid`,
        [revisionId, nowIso],
      );

      const deptRes = await client.query<{ department_code: string }>(
        `SELECT DISTINCT department_code FROM result.merit_entries WHERE revision_id = $1::uuid ORDER BY department_code ASC`,
        [revisionId],
      );
      const affectedDepartments = deptRes.rows.map((r) => r.department_code);

      const eventType =
        rev.revision_number === 1 ? EVENT_TYPES.RESULT_PUBLISHED : EVENT_TYPES.RESULT_REVISED;

      await enqueueOutboxEvent(client, 'result', {
        aggregateType: 'ResultRevision',
        aggregateId: revisionId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType,
          schemaVersion: 1,
          occurredAt: nowIso,
          producer: 'result-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `result-pub:v${rev.revision_number}`,
          payload: {
            revisionId,
            revisionNumber: rev.revision_number,
            meritHash: rev.merit_hash,
            totalCandidates: rev.total_candidates,
            affectedDepartments,
            publishedAt: nowIso,
          },
        },
      });

      return {
        revisionId,
        revisionNumber: rev.revision_number,
        status: 'PUBLISHED' as const,
        affectedDepartments,
        alreadyPublished: false,
      };
    });

    if (this.redis) {
      try {
        await this.redis.set('result:active_revision', String(out.revisionNumber), 'EX', 60);
      } catch {
        // Non-fatal: PostgreSQL remains authoritative
      }
    }

    this.onOutboxQueued?.();
    return out;
  }

  /**
   * Deletes merit_entries and result_read_models and deterministically rebuilds them
   * purely from immutable score_history_snapshots + normalisation_rules (Scenario 18).
   */
  async rebuildMeritAndReadModel(revisionId: string) {
    const nowIso = this.clock.now().toISOString();
    return withTransaction(this.pool, async (client) => {
      const revRes = await client.query<{
        id: string;
        revision_number: number;
        status: string;
        merit_hash: string | null;
        normalisation_ver: number;
        target_mean: number;
        target_std: number;
      }>(
        `SELECT r.id, r.revision_number, r.status, r.merit_hash, r.normalisation_ver,
                nr.target_mean, nr.target_std
         FROM result.result_revisions r
         JOIN result.normalisation_rules nr ON nr.id = r.normalisation_rule_id
         WHERE r.id = $1::uuid
         FOR UPDATE`,
        [revisionId],
      );
      const rev = revRes.rows[0];
      if (!rev) {
        throw new ResultDomainError(404, 'REVISION_NOT_FOUND', 'Result revision not found.');
      }

      await client.query(`DELETE FROM result.merit_entries WHERE revision_id = $1::uuid`, [
        revisionId,
      ]);
      await client.query(`DELETE FROM result.result_read_models WHERE revision_id = $1::uuid`, [
        revisionId,
      ]);

      const snapsRes = await client.query<{
        application_id: string;
        candidate_id: string;
        application_no: string;
        shift_code: string;
        department_code: string;
        raw_score: string;
        incorrect_count: number;
        answer_key_version: number;
        submitted_at: Date;
      }>(
        `SELECT * FROM result.score_history_snapshots WHERE revision_id = $1::uuid ORDER BY application_id ASC`,
        [revisionId],
      );

      const scoreRows: NormalisableScoreRow[] = snapsRes.rows.map((s) => ({
        applicationId: s.application_id,
        candidateId: s.candidate_id,
        applicationNumber: s.application_no,
        shiftCode: s.shift_code,
        departmentCode: s.department_code,
        rawScore: Number(s.raw_score),
        incorrectCount: s.incorrect_count,
        answerKeyVersion: s.answer_key_version,
        submittedAtIso: s.submitted_at.toISOString(),
      }));

      const rebuilt = computeNormalisedMeritList(scoreRows, {
        version: rev.normalisation_ver,
        targetMean: rev.target_mean,
        targetStd: rev.target_std,
      });

      const isVisible = rev.status === 'PUBLISHED';
      await this.writeMeritAndReadModels(
        client,
        revisionId,
        rev.revision_number,
        rev.normalisation_ver,
        rebuilt.ranked,
        isVisible,
        nowIso,
      );

      return {
        revisionId,
        originalMeritHash: rev.merit_hash,
        rebuiltMeritHash: rebuilt.meritHash,
        exactMatch: rev.merit_hash === rebuilt.meritHash,
        rebuiltCount: rebuilt.ranked.length,
      };
    });
  }

  /**
   * Candidate result lookup — cache-aside Redis with PostgreSQL authority (Correction #9 + Scenario 12).
   * Strictly enforces publishedAt <= clock.now() so results are NEVER visible pre-schedule!
   */
  private readonly inFlightLookups = new Map<string, Promise<Record<string, unknown>>>();

  async getCandidateResult(candidateId: string) {
    const now = this.clock.now();
    let revision: number | null = null;

    if (this.redis) {
      try {
        const cachedRev = await this.redis.get('result:active_revision');
        if (cachedRev !== null) {
          const parsedRev = Number(cachedRev);
          if (Number.isInteger(parsedRev) && parsedRev >= 0) revision = parsedRev;
        }
      } catch {
        // Fall back to PostgreSQL
      }
    }

    if (revision === null) {
      const publishedRevision = await this.pool.query<{ revision_number: number }>(
        `SELECT revision_number FROM result.result_revisions
         WHERE status = 'PUBLISHED' AND published_at <= $1::timestamptz
         ORDER BY revision_number DESC LIMIT 1`,
        [now.toISOString()],
      );
      revision = publishedRevision.rows[0]?.revision_number ?? 0;
      if (this.redis) {
        try {
          await this.redis.set('result:active_revision', String(revision), 'EX', 30);
        } catch {
          // Non-fatal
        }
      }
    }

    const cacheKey = `result:rev:${revision}:cand:${candidateId}`;

    if (this.redis) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached) as {
            publishedAt: string;
            [k: string]: unknown;
          };
          if (new Date(parsed.publishedAt).getTime() <= now.getTime()) {
            return { ...parsed, source: 'REDIS_CACHE' as const };
          }
        }
      } catch {
        // Gracefully fall back to PostgreSQL on Redis outage
      }
    }

    const existingFlight = this.inFlightLookups.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }

    const loadPromise = this.fetchCandidateResultFromDb(candidateId, cacheKey, now);
    this.inFlightLookups.set(cacheKey, loadPromise);
    try {
      return await loadPromise;
    } finally {
      this.inFlightLookups.delete(cacheKey);
    }
  }

  private async fetchCandidateResultFromDb(candidateId: string, cacheKey: string, now: Date) {
    const res = await this.pool.query<{
      application_id: string;
      application_no: string;
      revision_number: number;
      shift_code: string;
      department_code: string;
      rank: number;
      raw_score: string;
      normalised_score: string;
      answer_key_version: number;
      normalisation_ver: number;
      published_at: Date;
    }>(
      `SELECT rm.application_id, rm.application_no, rm.revision_number,
              rm.shift_code, rm.department_code, rm.rank,
              rm.raw_score::text, rm.normalised_score::text,
              rm.answer_key_version, rm.normalisation_ver, r.published_at
       FROM result.result_read_models rm
       JOIN result.result_revisions r ON r.id = rm.revision_id
       WHERE rm.candidate_id = $1::uuid
         AND rm.is_latest_visible = TRUE
         AND r.status = 'PUBLISHED'
         AND r.published_at <= $2::timestamptz
       LIMIT 1`,
      [candidateId, now.toISOString()],
    );

    const row = res.rows[0];
    if (!row) {
      throw new ResultDomainError(
        404,
        'RESULT_NOT_PUBLISHED',
        'No published result is available yet for this candidate.',
      );
    }

    const historyRes = await this.pool.query<{
      revision_number: number;
      rank: number;
      raw_score: string;
      normalised_score: string;
      answer_key_version: number;
      normalisation_ver: number;
      status: string;
      published_at: Date | null;
    }>(
      `SELECT rm.revision_number, rm.rank, rm.raw_score::text, rm.normalised_score::text,
              rm.answer_key_version, rm.normalisation_ver, r.status, r.published_at
       FROM result.result_read_models rm
       JOIN result.result_revisions r ON r.id = rm.revision_id
       WHERE rm.candidate_id = $1::uuid
         AND r.status IN ('PUBLISHED', 'SUPERSEDED')
         AND r.published_at <= $2::timestamptz
       ORDER BY rm.revision_number DESC`,
      [candidateId, now.toISOString()],
    );

    const payload = {
      applicationId: row.application_id,
      applicationNumber: row.application_no,
      revisionNumber: row.revision_number,
      shiftCode: row.shift_code,
      departmentCode: row.department_code,
      rank: row.rank,
      rawScore: Number(row.raw_score),
      normalisedScore: Number(row.normalised_score),
      answerKeyVersion: row.answer_key_version,
      normalisationVersion: row.normalisation_ver,
      publishedAt: row.published_at.toISOString(),
      revisions: historyRes.rows,
    };

    if (this.redis) {
      try {
        const ttlSeconds = 300 + Math.floor(Math.random() * 60);
        await this.redis.set(cacheKey, JSON.stringify(payload), 'EX', ttlSeconds);
      } catch {
        // Non-fatal
      }
    }

    return { ...payload, source: 'POSTGRESQL' as const };
  }

  private async writeMeritAndReadModels(
    client: PoolClient,
    revisionId: string,
    revisionNumber: number,
    normVer: number,
    ranked: ReturnType<typeof computeNormalisedMeritList>['ranked'],
    isVisible: boolean,
    nowIso: string,
  ): Promise<void> {
    const revIds = ranked.map(() => revisionId);
    const ranks = ranked.map((r) => r.rank);
    const appIds = ranked.map((r) => r.applicationId);
    const candIds = ranked.map((r) => r.candidateId);
    const appNos = ranked.map((r) => r.applicationNumber);
    const shifts = ranked.map((r) => r.shiftCode);
    const depts = ranked.map((r) => r.departmentCode ?? 'DEPT-01');
    const raws = ranked.map((r) => r.rawScore.toFixed(2));
    const norms = ranked.map((r) => r.normalisedScore);
    const kvers = ranked.map((r) => r.answerKeyVersion);

    await client.query(
      `INSERT INTO result.merit_entries (
        revision_id, rank, application_id, candidate_id, application_no,
        shift_code, department_code, raw_score, normalised_score, answer_key_version, normalisation_ver
       )
       SELECT t.rid, t.rk, t.aid, t.cid, t.ano, t.sh, t.dp, t.raw::numeric(6,2), t.nrm::numeric(8,4), t.kv, $11
       FROM UNNEST(
         $1::uuid[], $2::int[], $3::uuid[], $4::uuid[], $5::text[],
         $6::text[], $7::text[], $8::text[], $9::text[], $10::int[]
       ) AS t(rid, rk, aid, cid, ano, sh, dp, raw, nrm, kv)`,
      [revIds, ranks, appIds, candIds, appNos, shifts, depts, raws, norms, kvers, normVer],
    );

    await client.query(
      `INSERT INTO result.result_read_models (
        application_id, revision_id, revision_number, candidate_id, application_no,
        shift_code, department_code, rank, raw_score, normalised_score,
        answer_key_version, normalisation_ver, is_latest_visible, updated_at
       )
       SELECT t.aid, t.rid, $11, t.cid, t.ano, t.sh, t.dp, t.rk, t.raw::numeric(6,2), t.nrm::numeric(8,4), t.kv, $12, $13, $14::timestamptz
       FROM UNNEST(
         $1::uuid[], $2::int[], $3::uuid[], $4::uuid[], $5::text[],
         $6::text[], $7::text[], $8::text[], $9::text[], $10::int[]
       ) AS t(rid, rk, aid, cid, ano, sh, dp, raw, nrm, kv)`,
      [
        revIds,
        ranks,
        appIds,
        candIds,
        appNos,
        shifts,
        depts,
        raws,
        norms,
        kvers,
        revisionNumber,
        normVer,
        isVisible,
        nowIso,
      ],
    );
  }
}
