import crypto from 'node:crypto';
import { EVENT_TYPES, type AnswerKeyEntry } from '@pariksha/contracts';
import { enqueueOutboxEvent, withTransaction, type Pool } from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';

export class ScoringDomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class ScoringService {
  constructor(
    private readonly pool: Pool,
    private readonly clock: Clock,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async publishAnswerKey(
    input: {
      shiftCode: string;
      keyType: 'PROVISIONAL' | 'REVISED';
      entries: AnswerKeyEntry[];
      notes?: string;
    },
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    const nowIso = this.clock.now().toISOString();
    const out = await withTransaction(this.pool, async (client) => {
      const verRes = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(version), 0)::int AS max_ver FROM scoring.answer_key_versions WHERE shift_code = $1`,
        [input.shiftCode],
      );
      const version = (verRes.rows[0]?.max_ver ?? 0) + 1;
      const id = crypto.randomUUID();

      await client.query(
        `INSERT INTO scoring.answer_key_versions (
          id, shift_code, version, key_type, entries_json, notes, published_by, published_at
         ) VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6, $7, $8::timestamptz)`,
        [
          id,
          input.shiftCode,
          version,
          input.keyType,
          JSON.stringify(input.entries),
          input.notes ?? null,
          actor.sub,
          nowIso,
        ],
      );

      if (input.keyType === 'REVISED') {
        await enqueueOutboxEvent(client, 'scoring', {
          aggregateType: 'AnswerKeyVersion',
          aggregateId: id,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.ANSWER_KEY_REVISED,
            schemaVersion: 1,
            occurredAt: nowIso,
            producer: 'evaluation-service',
            correlationId: actor.correlationId,
            traceId: actor.traceId,
            idempotencyKey: `key-rev:${input.shiftCode}:v${version}`,
            payload: {
              answerKeyId: id,
              shiftCode: input.shiftCode,
              version,
              droppedQuestions: input.entries
                .filter((e) => e.isDropped)
                .map((e) => e.questionNumber),
            },
          },
        });
      }

      await client.query(
        `INSERT INTO scoring.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, reason, correlation_id, trace_id, occurred_at
         ) VALUES ($1, $2, 'ANSWER_KEY_PUBLISHED', 'AnswerKeyVersion', $3, $4::jsonb, $5, $6, $7, $8::timestamptz)`,
        [
          actor.sub,
          actor.role,
          id,
          JSON.stringify({ shiftCode: input.shiftCode, version, keyType: input.keyType }),
          input.notes ?? null,
          actor.correlationId,
          actor.traceId,
          nowIso,
        ],
      );

      return { id, shiftCode: input.shiftCode, version, keyType: input.keyType };
    });

    this.onOutboxQueued?.();
    return out;
  }

  async seedSheetProjections(params: {
    shiftCode: string;
    count: number;
    responsesTemplate: Record<string, string | null>;
    attendanceStatus?: 'PRESENT' | 'ABSENT' | 'UNKNOWN';
  }): Promise<{ inserted: number }> {
    const chunkSize = 10_000;
    let total = 0;
    const nowIso = this.clock.now().toISOString();
    const attStatus = params.attendanceStatus ?? 'PRESENT';
    const prefix = `SC-${params.shiftCode}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;

    for (let offset = 0; offset < params.count; offset += chunkSize) {
      const len = Math.min(chunkSize, params.count - offset);
      const sheetIds: string[] = new Array(len);
      const sheetCodes: string[] = new Array(len);
      const appIds: string[] = new Array(len);
      const candIds: string[] = new Array(len);
      const keys: string[] = new Array(len);
      const shas: string[] = new Array(len);
      const resps: string[] = new Array(len);

      const templateStr = JSON.stringify(params.responsesTemplate);
      for (let i = 0; i < len; i += 1) {
        const idx = offset + i + 1;
        sheetIds[i] = crypto.randomUUID();
        sheetCodes[i] = `${prefix}-${String(idx).padStart(7, '0')}`;
        appIds[i] = crypto.randomUUID();
        candIds[i] = crypto.randomUUID();
        keys[i] = `sheets/${params.shiftCode}/${sheetCodes[i]}.png`;
        shas[i] = crypto.createHash('sha256').update(sheetCodes[i]!).digest('hex');
        resps[i] = templateStr;
      }

      await this.pool.query(
        `INSERT INTO scoring.sheet_projections (
          sheet_id, sheet_code, application_id, candidate_id, shift_code,
          image_object_key, image_sha256, responses_json, attendance_status, updated_at
         )
         SELECT t.sid, t.scode, t.aid, t.cid, $8, t.obj, t.sha, t.resp::jsonb, $9, $10::timestamptz
         FROM UNNEST($1::uuid[], $2::text[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[])
           AS t(sid, scode, aid, cid, obj, sha, resp)`,
        [
          sheetIds,
          sheetCodes,
          appIds,
          candIds,
          keys,
          shas,
          resps,
          params.shiftCode,
          attStatus,
          nowIso,
        ],
      );
      total += len;
    }

    return { inserted: total };
  }

  async createScoringJob(
    input: {
      shiftCode: string;
      answerKeyId?: string;
      jobMode: 'INITIAL' | 'RESCORE_REVISED_KEY';
    },
    actor: { correlationId: string; traceId: string },
  ) {
    const out = await withTransaction(this.pool, async (client) => {
      const keyRes = input.answerKeyId
        ? await client.query<{ id: string; version: number }>(
            `SELECT id, version FROM scoring.answer_key_versions WHERE id = $1::uuid AND shift_code = $2`,
            [input.answerKeyId, input.shiftCode],
          )
        : await client.query<{ id: string; version: number }>(
            `SELECT id, version FROM scoring.answer_key_versions
             WHERE shift_code = $1 ORDER BY version DESC LIMIT 1`,
            [input.shiftCode],
          );

      const key = keyRes.rows[0];
      if (!key) {
        throw new ScoringDomainError(
          409,
          'ANSWER_KEY_MISSING',
          `No answer key found for ${input.shiftCode}.`,
        );
      }

      const cntRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM scoring.sheet_projections WHERE shift_code = $1`,
        [input.shiftCode],
      );
      const totalSheets = Number(cntRes.rows[0]?.cnt ?? 0);
      if (totalSheets === 0) {
        throw new ScoringDomainError(
          409,
          'NO_SHEETS_FOR_SHIFT',
          `No ingested sheets found for ${input.shiftCode}.`,
        );
      }

      await client.query(`SELECT pg_advisory_xact_lock(7106001)`);
      const verRes = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(scoring_version), 0)::int AS max_ver FROM scoring.scoring_jobs WHERE shift_code = $1`,
        [input.shiftCode],
      );
      const scoringVersion = (verRes.rows[0]?.max_ver ?? 0) + 1;
      const jobId = crypto.randomUUID();
      const nowIso = this.clock.now().toISOString();

      await client.query(
        `INSERT INTO scoring.scoring_jobs (
          id, shift_code, answer_key_id, answer_key_version, scoring_version,
          job_mode, status, total_sheets, started_at
         ) VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, 'PENDING', $7, $8::timestamptz)`,
        [
          jobId,
          input.shiftCode,
          key.id,
          key.version,
          scoringVersion,
          input.jobMode,
          totalSheets,
          nowIso,
        ],
      );

      await enqueueOutboxEvent(client, 'scoring', {
        aggregateType: 'ScoringJob',
        aggregateId: jobId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: 'scoring.job.requested',
          schemaVersion: 1,
          occurredAt: nowIso,
          producer: 'evaluation-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `scoring-job:${jobId}`,
          payload: {
            jobId,
            shiftCode: input.shiftCode,
            answerKeyVersion: key.version,
            scoringVersion,
            totalSheets,
          },
        },
      });

      return {
        jobId,
        shiftCode: input.shiftCode,
        answerKeyVersion: key.version,
        scoringVersion,
        totalSheets,
      };
    });

    this.onOutboxQueued?.();
    return out;
  }

  /**
   * Bulk objection submission (supports Scenario 9's 12,000 objections in seconds).
   */
  async submitObjectionsBatch(
    items: Array<{
      applicationId: string;
      candidateId: string;
      shiftCode: string;
      questionNumber: number;
      claimedOption: string | null;
      rationale: string;
      feePaise?: number;
      idempotencyKey: string;
    }>,
  ): Promise<{ inserted: number }> {
    const chunkSize = 2_000;
    const nowIso = this.clock.now().toISOString();
    let inserted = 0;

    for (let offset = 0; offset < items.length; offset += chunkSize) {
      const slice = items.slice(offset, offset + chunkSize);
      const ids = slice.map(() => crypto.randomUUID());
      const appIds = slice.map((x) => x.applicationId);
      const candIds = slice.map((x) => x.candidateId);
      const shifts = slice.map((x) => x.shiftCode);
      const qnums = slice.map((x) => x.questionNumber);
      const opts = slice.map((x) => x.claimedOption ?? '');
      const rats = slice.map((x) => x.rationale);
      const fees = slice.map((x) => x.feePaise ?? 5000);
      const ikeys = slice.map((x) => x.idempotencyKey);

      const res = await this.pool.query(
        `INSERT INTO scoring.objections (
          id, application_id, candidate_id, shift_code, question_number,
          claimed_option, rationale, fee_paise, status, refund_status, idempotency_key, created_at
         )
         SELECT t.id, t.aid, t.cid, t.sh, t.qn, NULLIF(t.opt, ''), t.rat, t.fee, 'SUBMITTED', 'NONE', t.ikey, $10::timestamptz
         FROM UNNEST(
           $1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::int[],
           $6::text[], $7::text[], $8::int[], $9::text[]
         ) AS t(id, aid, cid, sh, qn, opt, rat, fee, ikey)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [ids, appIds, candIds, shifts, qnums, opts, rats, fees, ikeys, nowIso],
      );
      inserted += res.rowCount ?? 0;
    }

    return { inserted };
  }

  /**
   * Adjudicates objections and enqueues EXACT-ONCE refund outbox events for UPHELD items (Scenario 9).
   */
  async adjudicateObjectionsByQuestion(
    input: {
      shiftCode: string;
      upheldQuestions: number[];
      decisionNote: string;
    },
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ): Promise<{ upheldCount: number; rejectedCount: number; refundEventsQueued: number }> {
    const nowIso = this.clock.now().toISOString();

    const out = await withTransaction(this.pool, async (client) => {
      const upheldRes = await client.query<{
        id: string;
        application_id: string;
        candidate_id: string;
        fee_paise: number;
      }>(
        `UPDATE scoring.objections
         SET status = 'UPHELD',
             refund_status = 'REFUND_REQUESTED',
             decision_note = $3,
             adjudicated_at = $4::timestamptz
         WHERE shift_code = $1
           AND status = 'SUBMITTED'
           AND question_number = ANY($2::int[])
         RETURNING id, application_id, candidate_id, fee_paise`,
        [input.shiftCode, input.upheldQuestions, input.decisionNote, nowIso],
      );

      const rejectedRes = await client.query(
        `UPDATE scoring.objections
         SET status = 'REJECTED',
             refund_status = 'NOT_ELIGIBLE',
             decision_note = $3,
             adjudicated_at = $4::timestamptz
         WHERE shift_code = $1
           AND status = 'SUBMITTED'
           AND NOT (question_number = ANY($2::int[]))`,
        [input.shiftCode, input.upheldQuestions, input.decisionNote, nowIso],
      );

      // Bulk insert exact-once outbox events (UNIQUE(event_type, idempotency_key))
      const rows = upheldRes.rows;
      let queued = 0;
      const chunkSize = 1_000;
      for (let offset = 0; offset < rows.length; offset += chunkSize) {
        const slice = rows.slice(offset, offset + chunkSize);
        const ids = slice.map(() => crypto.randomUUID());
        const aggIds = slice.map((r) => r.id);
        const ikeys = slice.map((r) => `obj-refund:${r.id}`);
        const payloads = slice.map((r) =>
          JSON.stringify({
            objectionId: r.id,
            applicationId: r.application_id,
            candidateId: r.candidate_id,
            amountPaise: r.fee_paise,
            reason: input.decisionNote,
          }),
        );

        const ins = await client.query(
          `INSERT INTO scoring.outbox_events (
            id, aggregate_type, aggregate_id, event_type, schema_version,
            idempotency_key, correlation_id, trace_id, producer, payload, status, created_at
           )
           SELECT t.id, 'Objection', t.aid, $5, 1, t.ikey, $6, $7, 'evaluation-service', t.payload::jsonb, 'PENDING', $8::timestamptz
           FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[])
             AS t(id, aid, ikey, payload)
           ON CONFLICT (event_type, idempotency_key) DO NOTHING`,
          [
            ids,
            aggIds,
            ikeys,
            payloads,
            EVENT_TYPES.OBJECTION_UPHELD,
            actor.correlationId,
            actor.traceId,
            nowIso,
          ],
        );
        queued += ins.rowCount ?? 0;
      }

      return {
        upheldCount: rows.length,
        rejectedCount: rejectedRes.rowCount ?? 0,
        refundEventsQueued: queued,
      };
    });

    this.onOutboxQueued?.();
    return out;
  }

  /**
   * Idempotently projects already-ingested scanning sheets into scoring.sheet_projections
   * (reconciles sheets ingested before scoring-worker queues were created).
   */
  async syncSheetProjections(
    rows: Array<{
      sheetId: string;
      sheetCode: string;
      applicationId: string;
      candidateId: string;
      shiftCode: string;
      imageObjectKey: string;
      imageSha256: string;
      responsesJson: Record<string, unknown>;
      attendanceStatus: string;
    }>,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const nowIso = this.clock.now().toISOString();
    for (const r of rows) {
      await this.pool.query(
        `INSERT INTO scoring.sheet_projections (
          sheet_id, sheet_code, application_id, candidate_id, shift_code,
          image_object_key, image_sha256, responses_json, attendance_status, updated_at
         ) VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $6, $7, $8::jsonb, $9, $10::timestamptz)
         ON CONFLICT (application_id) DO UPDATE SET
           responses_json = EXCLUDED.responses_json,
           attendance_status = CASE WHEN EXCLUDED.attendance_status <> 'UNKNOWN' THEN EXCLUDED.attendance_status ELSE scoring.sheet_projections.attendance_status END,
           updated_at = EXCLUDED.updated_at`,
        [
          r.sheetId,
          r.sheetCode,
          r.applicationId,
          r.candidateId,
          r.shiftCode,
          r.imageObjectKey,
          r.imageSha256,
          JSON.stringify(r.responsesJson),
          r.attendanceStatus,
          nowIso,
        ],
      );
    }
    return rows.length;
  }
}
