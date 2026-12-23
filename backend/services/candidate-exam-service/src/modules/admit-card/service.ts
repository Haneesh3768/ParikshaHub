import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import { EVENT_TYPES, verifyAdmitCardQrToken } from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';

export class AdmitCardDomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface ProjectionSyncRow {
  applicationId: string;
  candidateId: string;
  applicationNumber: string;
  fullName: string | null;
  photoObjectKey: string | null;
  photoVersion: number;
  centreId: string | null;
  centreCode: string | null;
  centreName: string | null;
  districtCode: string | null;
  address: string | null;
  shiftCode: string | null;
  examDate: string | null;
  startTime: string | null;
  endTime: string | null;
  seatNumber: number | null;
  allocationVersion: number;
  isAccessibleSeat: boolean;
  allocationStatus: string;
}

export class AdmitCardService {
  constructor(
    private readonly pool: Pool,
    private readonly qrSecret: string,
    private readonly clock: Clock,
    private readonly redis?: Redis | null,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async syncProjections(rows: ProjectionSyncRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const nowIso = this.clock.now().toISOString();

    for (const r of rows) {
      await this.pool.query(
        `INSERT INTO admit_card.card_candidate_projections (
          application_id, candidate_id, application_number, full_name,
          photo_object_key, photo_version,
          centre_id, centre_code, centre_name, district_code, address,
          shift_code, exam_date, start_time, end_time,
          seat_number, allocation_version, is_accessible_seat, allocation_status, updated_at
         ) VALUES (
          $1::uuid, $2::uuid, $3, $4,
          $5, $6,
          $7::uuid, $8, $9, $10, $11,
          $12, $13, $14, $15,
          $16, $17, $18, $19, $20::timestamptz
         )
         ON CONFLICT (application_id) DO UPDATE SET
           application_number = EXCLUDED.application_number,
           full_name = COALESCE(EXCLUDED.full_name, admit_card.card_candidate_projections.full_name),
           photo_object_key = COALESCE(EXCLUDED.photo_object_key, admit_card.card_candidate_projections.photo_object_key),
           photo_version = GREATEST(admit_card.card_candidate_projections.photo_version, EXCLUDED.photo_version),
           centre_id = COALESCE(EXCLUDED.centre_id, admit_card.card_candidate_projections.centre_id),
           centre_code = COALESCE(EXCLUDED.centre_code, admit_card.card_candidate_projections.centre_code),
           centre_name = COALESCE(EXCLUDED.centre_name, admit_card.card_candidate_projections.centre_name),
           district_code = COALESCE(EXCLUDED.district_code, admit_card.card_candidate_projections.district_code),
           address = COALESCE(EXCLUDED.address, admit_card.card_candidate_projections.address),
           shift_code = COALESCE(EXCLUDED.shift_code, admit_card.card_candidate_projections.shift_code),
           exam_date = COALESCE(EXCLUDED.exam_date, admit_card.card_candidate_projections.exam_date),
           start_time = COALESCE(EXCLUDED.start_time, admit_card.card_candidate_projections.start_time),
           end_time = COALESCE(EXCLUDED.end_time, admit_card.card_candidate_projections.end_time),
           seat_number = COALESCE(EXCLUDED.seat_number, admit_card.card_candidate_projections.seat_number),
           allocation_version = GREATEST(admit_card.card_candidate_projections.allocation_version, EXCLUDED.allocation_version),
           is_accessible_seat = CASE WHEN EXCLUDED.allocation_version >= admit_card.card_candidate_projections.allocation_version THEN EXCLUDED.is_accessible_seat ELSE admit_card.card_candidate_projections.is_accessible_seat END,
           allocation_status = CASE WHEN EXCLUDED.allocation_version >= admit_card.card_candidate_projections.allocation_version THEN EXCLUDED.allocation_status ELSE admit_card.card_candidate_projections.allocation_status END,
           updated_at = EXCLUDED.updated_at`,
        [
          r.applicationId,
          r.candidateId,
          r.applicationNumber,
          r.fullName,
          r.photoObjectKey,
          Math.max(1, r.photoVersion),
          r.centreId,
          r.centreCode,
          r.centreName,
          r.districtCode,
          r.address,
          r.shiftCode,
          r.examDate,
          r.startTime,
          r.endTime,
          r.seatNumber,
          Math.max(0, r.allocationVersion),
          r.isAccessibleSeat,
          r.allocationStatus,
          nowIso,
        ],
      );
    }

    return rows.length;
  }

  /**
   * Queues a BULK_INITIAL job for allocated candidates missing an up-to-date VALID card.
   */
  async createBulkGenerationJob(actor: {
    sub: string;
    role: string;
    correlationId: string;
    traceId: string;
  }): Promise<{ jobId: string; totalCards: number; priority: number }> {
    const out = await withTransaction(this.pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(7104001)`);

      const eligibleRes = await client.query<{
        application_id: string;
        candidate_id: string;
        next_version: number;
      }>(
        `SELECT p.application_id,
                p.candidate_id,
                COALESCE((SELECT MAX(c.card_version) + 1 FROM admit_card.admit_cards c WHERE c.application_id = p.application_id), 1)::int AS next_version
         FROM admit_card.card_candidate_projections p
         WHERE p.allocation_status = 'ACTIVE'
           AND p.seat_number IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM admit_card.admit_cards c
             WHERE c.application_id = p.application_id
               AND c.status = 'VALID'
               AND c.allocation_version >= p.allocation_version
               AND c.photo_version >= p.photo_version
           )
         ORDER BY p.application_number ASC, p.application_id ASC`,
      );

      if (eligibleRes.rows.length === 0) {
        throw new AdmitCardDomainError(
          409,
          'NO_PENDING_ADMIT_CARDS',
          'All actively allocated candidates already have up-to-date valid admit cards (or no allocations exist yet).',
        );
      }

      const jobId = crypto.randomUUID();
      const now = this.clock.now();
      const totalCards = eligibleRes.rows.length;

      await client.query(
        `INSERT INTO admit_card.admit_card_jobs (
          id, job_mode, priority, status, total_cards, started_at
         ) VALUES ($1::uuid, 'BULK_INITIAL', 1, 'PENDING', $2, $3::timestamptz)`,
        [jobId, totalCards, now.toISOString()],
      );

      const jobIds = eligibleRes.rows.map(() => jobId);
      const seqs = eligibleRes.rows.map((_, idx) => idx);
      const appIds = eligibleRes.rows.map((r) => r.application_id);
      const candIds = eligibleRes.rows.map((r) => r.candidate_id);
      const vers = eligibleRes.rows.map((r) => r.next_version);
      const reasons = eligibleRes.rows.map(() => 'ALLOCATION_ISSUED');

      await client.query(
        `INSERT INTO admit_card.admit_card_job_items (
          job_id, seq_index, application_id, candidate_id, target_version, trigger_reason, status
         )
         SELECT t.jid, t.seq, t.aid, t.cid, t.ver, t.reason, 'PENDING'
         FROM UNNEST($1::uuid[], $2::int[], $3::uuid[], $4::uuid[], $5::int[], $6::text[])
           AS t(jid, seq, aid, cid, ver, reason)`,
        [jobIds, seqs, appIds, candIds, vers, reasons],
      );

      await enqueueOutboxEvent(client, 'admit_card', {
        aggregateType: 'AdmitCardJob',
        aggregateId: jobId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: EVENT_TYPES.ADMIT_CARD_JOB_REQUESTED,
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          producer: 'admit-card-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `card-job:${jobId}`,
          payload: {
            jobId,
            jobMode: 'BULK_INITIAL',
            priority: 1,
            routingKey: 'admit_card.job.requested.bulk',
            totalCards,
          },
        },
      });

      await client.query(
        `INSERT INTO admit_card.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, correlation_id, trace_id, occurred_at
        ) VALUES ($1, $2, 'ADMIT_CARD_BULK_JOB_QUEUED', 'AdmitCardJob', $3, $4::jsonb, $5, $6, $7::timestamptz)`,
        [
          actor.sub,
          actor.role,
          jobId,
          JSON.stringify({ totalCards }),
          actor.correlationId,
          actor.traceId,
          now.toISOString(),
        ],
      );

      return { jobId, totalCards, priority: 1 };
    });

    this.onOutboxQueued?.();
    return out;
  }

  /**
   * Queues an URGENT (priority 10) regeneration job for a single candidate/application
   * (e.g. photo update in Scenario 5 or centre reallocation in Scenario 3).
   */
  async createUrgentSingleJob(
    candidateId: string,
    mode: 'URGENT_PHOTO' | 'CENTRE_REALLOCATION',
    triggerReason: string,
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ): Promise<{ jobId: string; applicationId: string; targetVersion: number; priority: number }> {
    const out = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query<{
        application_id: string;
        allocation_status: string;
        seat_number: number | null;
      }>(
        `SELECT application_id, allocation_status, seat_number
         FROM admit_card.card_candidate_projections
         WHERE candidate_id = $1::uuid`,
        [candidateId],
      );
      const proj = projRes.rows[0];
      if (!proj || proj.allocation_status !== 'ACTIVE' || proj.seat_number === null) {
        throw new AdmitCardDomainError(
          409,
          'CANDIDATE_NOT_ALLOCATED',
          'Candidate does not have an active seat allocation to regenerate an admit card.',
        );
      }

      const maxVerRes = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(card_version), 0)::int AS max_ver
         FROM admit_card.admit_cards
         WHERE application_id = $1::uuid`,
        [proj.application_id],
      );
      const targetVersion = (maxVerRes.rows[0]?.max_ver ?? 0) + 1;
      const jobId = crypto.randomUUID();
      const now = this.clock.now();

      await client.query(
        `INSERT INTO admit_card.admit_card_jobs (
          id, job_mode, priority, status, total_cards, started_at
         ) VALUES ($1::uuid, $2, 10, 'PENDING', 1, $3::timestamptz)`,
        [jobId, mode, now.toISOString()],
      );

      await client.query(
        `INSERT INTO admit_card.admit_card_job_items (
          job_id, seq_index, application_id, candidate_id, target_version, trigger_reason, status
         ) VALUES ($1::uuid, 0, $2::uuid, $3::uuid, $4, $5, 'PENDING')`,
        [jobId, proj.application_id, candidateId, targetVersion, triggerReason],
      );

      await enqueueOutboxEvent(client, 'admit_card', {
        aggregateType: 'AdmitCardJob',
        aggregateId: jobId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: EVENT_TYPES.ADMIT_CARD_JOB_REQUESTED,
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          producer: 'admit-card-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `card-job:${jobId}`,
          payload: {
            jobId,
            jobMode: mode,
            priority: 10,
            routingKey: 'admit_card.job.requested.urgent',
            totalCards: 1,
            candidateId,
            applicationId: proj.application_id,
            targetVersion,
          },
        },
      });

      return { jobId, applicationId: proj.application_id, targetVersion, priority: 10 };
    });

    this.onOutboxQueued?.();
    return out;
  }

  /**
   * Verifies a scanned admit card QR token.
   * PostgreSQL is ALWAYS authoritative (Correction #9); Redis is non-authoritative read-through metadata.
   */
  async verifyQrToken(token: string) {
    const verified = verifyAdmitCardQrToken(token, this.qrSecret);
    if (!verified.valid) {
      throw new AdmitCardDomainError(
        400,
        verified.reason,
        'Admit card QR token failed signature verification.',
      );
    }

    const { qrTokenJti, cardId, cardVersion } = verified.payload;

    const cardRes = await this.pool.query<{
      id: string;
      card_number: string;
      card_version: number;
      application_id: string;
      candidate_id: string;
      status: string;
      invalidation_reason: string | null;
      replaced_by_card_id: string | null;
      allocation_version: number;
      photo_version: number;
      generated_at: Date;
      invalidated_at: Date | null;
      full_name: string | null;
      application_number: string | null;
      centre_code: string | null;
      centre_name: string | null;
      district_code: string | null;
      shift_code: string | null;
      exam_date: string | null;
      seat_number: number | null;
    }>(
      `SELECT c.id, c.card_number, c.card_version, c.application_id, c.candidate_id,
              c.status, c.invalidation_reason, c.replaced_by_card_id,
              c.allocation_version, c.photo_version, c.generated_at, c.invalidated_at,
              p.full_name, p.application_number, p.centre_code, p.centre_name,
              p.district_code, p.shift_code, p.exam_date, p.seat_number
       FROM admit_card.admit_cards c
       LEFT JOIN admit_card.card_candidate_projections p ON p.application_id = c.application_id
       WHERE c.qr_token_jti = $1::uuid`,
      [qrTokenJti],
    );

    const card = cardRes.rows[0];
    if (!card || card.id !== cardId || card.card_version !== cardVersion) {
      throw new AdmitCardDomainError(
        404,
        'ADMIT_CARD_NOT_FOUND',
        'No admit card matches this QR token.',
      );
    }

    // Best-effort Redis cache sync (never trusted over PostgreSQL for VALID/INVALID status)
    if (this.redis) {
      try {
        await this.redis.set(
          `qr:card:${qrTokenJti}`,
          JSON.stringify({ status: card.status, cardVersion: card.card_version }),
          'EX',
          60,
        );
      } catch {
        // Redis failure must never break QR verification
      }
    }

    return {
      valid: card.status === 'VALID',
      authoritativeSource: 'POSTGRESQL' as const,
      status: card.status,
      cardId: card.id,
      cardNumber: card.card_number,
      cardVersion: card.card_version,
      applicationNumber: card.application_number,
      candidateName: card.full_name,
      centreCode: card.centre_code,
      centreName: card.centre_name,
      districtCode: card.district_code,
      shiftCode: card.shift_code,
      examDate: card.exam_date,
      seatNumber: card.seat_number,
      allocationVersion: card.allocation_version,
      photoVersion: card.photo_version,
      invalidationReason: card.invalidation_reason,
      replacedByCardId: card.replaced_by_card_id,
      generatedAt: card.generated_at,
      invalidatedAt: card.invalidated_at,
    };
  }
}

/**
 * Handles RabbitMQ projection events inside IdempotentConsumer's local ACID transaction.
 * Returns invalidated Redis QR cache keys to delete post-commit.
 */
export async function handleAdmitCardProjectionEvent(
  txClient: PoolClient,
  eventType: string,
  payload: Record<string, unknown>,
  clock: Clock,
  trace: { correlationId: string; traceId: string },
): Promise<{ invalidatedQrKeys: string[]; queuedUrgentJob: boolean }> {
  const now = clock.now();
  const nowIso = now.toISOString();
  const invalidatedQrKeys: string[] = [];
  let queuedUrgentJob = false;

  if (eventType === EVENT_TYPES.APPLICATION_SUBMITTED) {
    const applicationId = String(payload.applicationId ?? '');
    const candidateId = String(payload.candidateId ?? '');
    const applicationNumber = String(payload.applicationNumber ?? '');
    if (!applicationId || !candidateId || !applicationNumber) {
      return { invalidatedQrKeys, queuedUrgentJob };
    }
    await txClient.query(
      `INSERT INTO admit_card.card_candidate_projections (
        application_id, candidate_id, application_number, full_name, updated_at
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5::timestamptz)
       ON CONFLICT (application_id) DO UPDATE SET
         application_number = EXCLUDED.application_number,
         full_name = COALESCE(EXCLUDED.full_name, admit_card.card_candidate_projections.full_name),
         updated_at = EXCLUDED.updated_at`,
      [
        applicationId,
        candidateId,
        applicationNumber,
        typeof payload.fullName === 'string' ? payload.fullName : null,
        nowIso,
      ],
    );
  } else if (eventType === EVENT_TYPES.CANDIDATE_PHOTO_UPDATED) {
    const candidateId = String(payload.candidateId ?? '');
    const photoVersion = Number(payload.photoVersion ?? 0);
    const photoObjectKey =
      typeof payload.photoObjectKey === 'string' ? payload.photoObjectKey : null;
    if (!candidateId || !Number.isInteger(photoVersion) || photoVersion < 1) {
      return { invalidatedQrKeys, queuedUrgentJob };
    }

    const projRes = await txClient.query<{
      application_id: string;
      allocation_status: string;
      seat_number: number | null;
      photo_version: number;
    }>(
      `UPDATE admit_card.card_candidate_projections
       SET photo_object_key = COALESCE($2, photo_object_key),
           photo_version = GREATEST(photo_version, $3),
           updated_at = $4::timestamptz
       WHERE candidate_id = $1::uuid
       RETURNING application_id, allocation_status, seat_number, photo_version`,
      [candidateId, photoObjectKey, photoVersion, nowIso],
    );

    const proj = projRes.rows[0];
    if (proj && proj.allocation_status === 'ACTIVE' && proj.seat_number !== null) {
      // Scenario 5: Photo changed after allocation -> queue ONLY this candidate on urgent queue (priority 10)
      const validRes = await txClient.query<{ id: string; max_ver: number }>(
        `SELECT
           (SELECT id FROM admit_card.admit_cards WHERE application_id = $1::uuid AND status = 'VALID' LIMIT 1) AS id,
           COALESCE((SELECT MAX(card_version) FROM admit_card.admit_cards WHERE application_id = $1::uuid), 0)::int AS max_ver`,
        [proj.application_id],
      );
      const existingValidId = validRes.rows[0]?.id;
      if (existingValidId) {
        const targetVersion = (validRes.rows[0]?.max_ver ?? 0) + 1;
        const jobId = crypto.randomUUID();
        await txClient.query(
          `INSERT INTO admit_card.admit_card_jobs (
            id, job_mode, priority, status, total_cards, started_at
           ) VALUES ($1::uuid, 'URGENT_PHOTO', 10, 'PENDING', 1, $2::timestamptz)`,
          [jobId, nowIso],
        );
        await txClient.query(
          `INSERT INTO admit_card.admit_card_job_items (
            job_id, seq_index, application_id, candidate_id, target_version, trigger_reason, status
           ) VALUES ($1::uuid, 0, $2::uuid, $3::uuid, $4, 'PHOTO_UPDATED', 'PENDING')`,
          [jobId, proj.application_id, candidateId, targetVersion],
        );
        await enqueueOutboxEvent(txClient, 'admit_card', {
          aggregateType: 'AdmitCardJob',
          aggregateId: jobId,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.ADMIT_CARD_JOB_REQUESTED,
            schemaVersion: 1,
            occurredAt: nowIso,
            producer: 'admit-card-service',
            correlationId: trace.correlationId,
            traceId: trace.traceId,
            idempotencyKey: `photo-regen:${candidateId}:v${photoVersion}`,
            payload: {
              jobId,
              jobMode: 'URGENT_PHOTO',
              priority: 10,
              routingKey: 'admit_card.job.requested.urgent',
              totalCards: 1,
              candidateId,
              applicationId: proj.application_id,
              photoVersion,
              targetVersion,
            },
          },
        });
        queuedUrgentJob = true;
      }
    }
  } else if (
    eventType === EVENT_TYPES.CENTRE_CANCELLED ||
    eventType === EVENT_TYPES.CAPACITY_SHORTFALL_DETECTED
  ) {
    const affectedIds = Array.isArray(payload.affectedApplicationIds)
      ? payload.affectedApplicationIds.map(String).filter(Boolean)
      : [];
    const cancelledCentreId =
      typeof payload.cancelledCentreId === 'string' ? payload.cancelledCentreId : null;
    const newStatus =
      eventType === EVENT_TYPES.CAPACITY_SHORTFALL_DETECTED ||
      payload.reallocationStatus === 'SUSPENDED_CAPACITY_SHORTFALL'
        ? 'SUSPENDED_CAPACITY_SHORTFALL'
        : 'INVALID';
    const reason =
      newStatus === 'SUSPENDED_CAPACITY_SHORTFALL'
        ? 'CAPACITY_SHORTFALL_EXCEPTION'
        : 'CENTRE_CANCELLED';

    const invRes =
      affectedIds.length > 0
        ? await txClient.query<{ id: string; qr_token_jti: string; application_id: string }>(
            `UPDATE admit_card.admit_cards
             SET status = $2,
                 invalidation_reason = $3,
                 invalidated_at = $4::timestamptz
             WHERE application_id = ANY($1::uuid[]) AND status = 'VALID'
             RETURNING id, qr_token_jti, application_id`,
            [affectedIds, newStatus, reason, nowIso],
          )
        : cancelledCentreId
          ? await txClient.query<{ id: string; qr_token_jti: string; application_id: string }>(
              `UPDATE admit_card.admit_cards c
               SET status = $2,
                   invalidation_reason = $3,
                   invalidated_at = $4::timestamptz
               FROM admit_card.card_candidate_projections p
               WHERE c.application_id = p.application_id
                 AND p.centre_id = $1::uuid
                 AND c.status = 'VALID'
               RETURNING c.id, c.qr_token_jti, c.application_id`,
              [cancelledCentreId, newStatus, reason, nowIso],
            )
          : { rows: [] };

    for (const row of invRes.rows) {
      invalidatedQrKeys.push(`qr:card:${row.qr_token_jti}`);
      await enqueueOutboxEvent(txClient, 'admit_card', {
        aggregateType: 'AdmitCard',
        aggregateId: row.id,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: EVENT_TYPES.ADMIT_CARD_INVALIDATED,
          schemaVersion: 1,
          occurredAt: nowIso,
          producer: 'admit-card-service',
          correlationId: trace.correlationId,
          traceId: trace.traceId,
          idempotencyKey: `card-inv:${row.id}:${reason}`,
          payload: {
            cardId: row.id,
            applicationId: row.application_id,
            reason,
            status: newStatus,
          },
        },
      });
    }
  }

  return { invalidatedQrKeys, queuedUrgentJob };
}
