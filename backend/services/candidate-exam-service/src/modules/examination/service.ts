import crypto from 'node:crypto';
import {
  runDeterministicAllocation,
  type AllocationCandidateInput,
  type CentreShiftSlot,
  type DistrictAdjacency,
} from '@pariksha/allocation-domain';
import { EVENT_TYPES, FULL_DISTRICTS } from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withTransaction,
  type Pool,
  type PoolClient,
} from '@pariksha/database';
import type { Clock } from '@pariksha/shared-config';

export class ExaminationDomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface NetworkSeedConfig {
  districtCount: number;
  centresPerDistrict: number;
  totalCapacityPerSlot: number;
  accessibleCapacityPerSlot: number;
}

export class ExaminationService {
  constructor(
    private readonly pool: Pool,
    private readonly clock: Clock,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async seedNetwork(
    config: NetworkSeedConfig,
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ): Promise<{ districts: number; shifts: number; centres: number; slots: number }> {
    const selectedDistricts = FULL_DISTRICTS.slice(0, config.districtCount);
    const shiftDefs = [
      { code: 'SHIFT-1', date: '2027-01-10', start: '09:00', end: '12:00', order: 1 },
      { code: 'SHIFT-2', date: '2027-01-10', start: '14:30', end: '17:30', order: 2 },
      { code: 'SHIFT-3', date: '2027-01-11', start: '09:00', end: '12:00', order: 3 },
    ];

    const summary = await withTransaction(this.pool, async (client) => {
      // 1. Upsert Districts with circular adjacency neighbours
      for (let i = 0; i < selectedDistricts.length; i += 1) {
        const d = selectedDistricts[i]!;
        const adj: string[] = [];
        for (let offset = 1; offset <= Math.min(4, selectedDistricts.length - 1); offset += 1) {
          const next = selectedDistricts[(i + offset) % selectedDistricts.length]!;
          adj.push(next.code);
        }
        await client.query(
          `INSERT INTO examination.districts (code, name, region_order, adjacency_order)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, region_order = EXCLUDED.region_order, adjacency_order = EXCLUDED.adjacency_order`,
          [d.code, d.name, d.regionOrder, JSON.stringify(adj)],
        );
      }

      // 2. Upsert 3 Shifts across 2 days
      const shiftIds: string[] = [];
      for (const s of shiftDefs) {
        const res = await client.query<{ id: string }>(
          `INSERT INTO examination.exam_shifts (id, shift_code, exam_date, start_time, end_time, shift_order)
           VALUES ($1::uuid, $2, $3::date, $4, $5, $6)
           ON CONFLICT (shift_code) DO UPDATE SET exam_date = EXCLUDED.exam_date
           RETURNING id`,
          [crypto.randomUUID(), s.code, s.date, s.start, s.end, s.order],
        );
        shiftIds.push(res.rows[0]!.id);
      }

      // 3. Bulk insert centres and centre_shift_capacities
      const centreIds: string[] = [];
      const centreCodes: string[] = [];
      const centreNames: string[] = [];
      const centreDistricts: string[] = [];
      const centreAddrs: string[] = [];

      for (const d of selectedDistricts) {
        for (let c = 1; c <= config.centresPerDistrict; c += 1) {
          const cNum = String(c).padStart(2, '0');
          centreIds.push(crypto.randomUUID());
          centreCodes.push(`CTR-${d.code}-${cNum}`);
          centreNames.push(`${d.name} Examination Centre ${cNum}`);
          centreDistricts.push(d.code);
          centreAddrs.push(`Sector ${c}, ${d.name}`);
        }
      }

      const insertedCentres = await client.query<{ id: string; centre_code: string }>(
        `INSERT INTO examination.exam_centres (id, centre_code, name, district_code, address)
         SELECT t.id, t.code, t.name, t.dist, t.addr
         FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
           AS t(id, code, name, dist, addr)
         ON CONFLICT (centre_code) DO UPDATE SET name = EXCLUDED.name
         RETURNING id, centre_code`,
        [centreIds, centreCodes, centreNames, centreDistricts, centreAddrs],
      );

      const slotIds: string[] = [];
      const slotCentreIds: string[] = [];
      const slotShiftIds: string[] = [];
      const slotTotalCaps: number[] = [];
      const slotAccCaps: number[] = [];

      for (const row of insertedCentres.rows) {
        for (const shiftId of shiftIds) {
          slotIds.push(crypto.randomUUID());
          slotCentreIds.push(row.id);
          slotShiftIds.push(shiftId);
          slotTotalCaps.push(config.totalCapacityPerSlot);
          slotAccCaps.push(config.accessibleCapacityPerSlot);
        }
      }

      await client.query(
        `INSERT INTO examination.centre_shift_capacities (
          id, centre_id, shift_id, total_capacity, accessible_capacity
         )
         SELECT t.id, t.cid, t.sid, t.tot, t.acc
         FROM UNNEST($1::uuid[], $2::uuid[], $3::uuid[], $4::int[], $5::int[])
           AS t(id, cid, sid, tot, acc)
         ON CONFLICT (centre_id, shift_id) DO NOTHING`,
        [slotIds, slotCentreIds, slotShiftIds, slotTotalCaps, slotAccCaps],
      );

      await client.query(
        `INSERT INTO examination.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, correlation_id, trace_id, occurred_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [
          actor.sub,
          actor.role,
          'EXAM_NETWORK_SEEDED',
          'ExamNetwork',
          'default',
          JSON.stringify({
            districts: selectedDistricts.length,
            shifts: shiftIds.length,
            centres: insertedCentres.rows.length,
            slots: slotIds.length,
          }),
          actor.correlationId,
          actor.traceId,
          this.clock.now().toISOString(),
        ],
      );

      return {
        districts: selectedDistricts.length,
        shifts: shiftIds.length,
        centres: insertedCentres.rows.length,
        slots: slotIds.length,
      };
    });

    return summary;
  }

  async addCentre(
    input: {
      centreCode: string;
      name: string;
      districtCode: string;
      address: string;
      totalCapacityPerSlot: number;
      accessibleCapacityPerSlot: number;
    },
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    return withTransaction(this.pool, async (client) => {
      const centreId = crypto.randomUUID();
      const shiftsRes = await client.query<{ id: string }>(
        `SELECT id FROM examination.exam_shifts ORDER BY shift_order ASC`,
      );
      if (shiftsRes.rows.length === 0) {
        throw new ExaminationDomainError(
          409,
          'SHIFTS_NOT_CONFIGURED',
          'Initialize shifts before adding a centre.',
        );
      }

      const res = await client.query(
        `INSERT INTO examination.exam_centres (id, centre_code, name, district_code, address)
         VALUES ($1::uuid, $2, $3, $4, $5)
         RETURNING *`,
        [centreId, input.centreCode, input.name, input.districtCode, input.address],
      );

      for (const s of shiftsRes.rows) {
        await client.query(
          `INSERT INTO examination.centre_shift_capacities (
            id, centre_id, shift_id, total_capacity, accessible_capacity
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)`,
          [
            crypto.randomUUID(),
            centreId,
            s.id,
            input.totalCapacityPerSlot,
            input.accessibleCapacityPerSlot,
          ],
        );
      }

      await client.query(
        `INSERT INTO examination.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, correlation_id, trace_id, occurred_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [
          actor.sub,
          actor.role,
          'EXAM_CENTRE_CREATED',
          'ExamCentre',
          centreId,
          JSON.stringify(input),
          actor.correlationId,
          actor.traceId,
          this.clock.now().toISOString(),
        ],
      );

      return res.rows[0];
    });
  }

  /**
   * High-throughput bulk synthetic eligible candidate seeder using UNNEST chunks
   * so 900,000-candidate Scenario 2 runs complete in seconds on local Postgres.
   */
  async seedEligibleCandidates(params: {
    count: number;
    districtCount: number;
    accessibleRatio?: number;
    appNumberPrefix?: string;
  }): Promise<{ inserted: number }> {
    const chunkSize = 20_000;
    const accessEvery =
      params.accessibleRatio && params.accessibleRatio > 0
        ? Math.max(1, Math.round(1 / params.accessibleRatio))
        : 50;
    const prefix =
      params.appNumberPrefix ?? `PH2026-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
    const baseTimeMs = new Date('2026-12-01T00:00:00.000Z').getTime();

    let totalInserted = 0;

    for (let offset = 0; offset < params.count; offset += chunkSize) {
      const len = Math.min(chunkSize, params.count - offset);
      const appIds: string[] = new Array(len);
      const candIds: string[] = new Array(len);
      const appNums: string[] = new Array(len);
      const prefs: string[] = new Array(len);
      const gfFlags: boolean[] = new Array(len);
      const submittedIso: string[] = new Array(len);

      for (let i = 0; i < len; i += 1) {
        const idx = offset + i;
        appIds[i] = crypto.randomUUID();
        candIds[i] = crypto.randomUUID();
        appNums[i] = `${prefix}-${String(idx + 1).padStart(7, '0')}`;
        const d1 = `DIST-${String((idx % params.districtCount) + 1).padStart(2, '0')}`;
        const d2 = `DIST-${String(((idx + 1) % params.districtCount) + 1).padStart(2, '0')}`;
        const d3 = `DIST-${String(((idx + 2) % params.districtCount) + 1).padStart(2, '0')}`;
        prefs[i] = JSON.stringify([d1, d2, d3]);
        gfFlags[i] = idx % accessEvery === 0;
        submittedIso[i] = new Date(baseTimeMs + idx * 10).toISOString();
      }

      await this.pool.query(
        `INSERT INTO examination.eligible_candidates (
          application_id, candidate_id, application_number, district_preferences,
          ground_floor_required, scribe_extra_time_required, submitted_at, is_eligible
         )
         SELECT
           t.aid, t.cid, t.anum, t.prefs::jsonb, t.gf, FALSE, t.sub, TRUE
         FROM UNNEST($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::boolean[], $6::timestamptz[])
           AS t(aid, cid, anum, prefs, gf, sub)
         ON CONFLICT (application_id) DO NOTHING`,
        [appIds, candIds, appNums, prefs, gfFlags, submittedIso],
      );

      totalInserted += len;
    }

    return { inserted: totalInserted };
  }

  /**
   * Freezes an immutable input snapshot of unallocated eligible candidates
   * and schedules an allocation run via transactional outbox.
   */
  async createInitialAllocationRun(actor: {
    sub: string;
    role: string;
    correlationId: string;
    traceId: string;
  }): Promise<{
    runId: string;
    snapshotId: string;
    snapshotHash: string;
    totalCandidates: number;
  }> {
    const result = await withTransaction(this.pool, async (client) => {
      // Serialize concurrent initial allocation triggers so double-clicks cannot freeze duplicate snapshots
      await client.query(`SELECT pg_advisory_xact_lock(7103001)`);
      const activeRunRes = await client.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM examination.allocation_runs
         WHERE run_mode = 'FULL_INITIAL' AND status IN ('PENDING', 'RUNNING')
         ORDER BY started_at DESC
         LIMIT 1`,
      );
      if (activeRunRes.rows.length > 0) {
        const active = activeRunRes.rows[0]!;
        throw new ExaminationDomainError(
          409,
          'ALLOCATION_RUN_ALREADY_ACTIVE',
          `An initial allocation run (${active.id}) is already ${active.status}. Wait for it to finish before triggering another run.`,
          { activeRunId: active.id, status: active.status },
        );
      }

      const snapshotId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const now = this.clock.now();

      const capSummaryRes = await client.query<{
        centre_id: string;
        shift_id: string;
        total_capacity: number;
        accessible_capacity: number;
        allocated_general: number;
        allocated_accessible: number;
      }>(
        `SELECT csc.centre_id, csc.shift_id, csc.total_capacity, csc.accessible_capacity,
                csc.allocated_general, csc.allocated_accessible
         FROM examination.centre_shift_capacities csc
         JOIN examination.exam_centres ec ON ec.id = csc.centre_id
         WHERE ec.is_active = TRUE
         ORDER BY ec.centre_code ASC, csc.shift_id ASC`,
      );
      if (capSummaryRes.rows.length === 0) {
        throw new ExaminationDomainError(
          409,
          'NO_ACTIVE_CENTRES',
          'No active examination centres found. Seed centres & shifts first before running allocation.',
        );
      }

      const eligibleRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM examination.eligible_candidates ec
         WHERE ec.is_eligible = TRUE
           AND NOT EXISTS (
             SELECT 1 FROM examination.allocations a
             WHERE a.application_id = ec.application_id AND a.status = 'ACTIVE'
           )`,
      );
      const totalCandidates = Number(eligibleRes.rows[0]?.cnt ?? 0);
      if (totalCandidates === 0) {
        throw new ExaminationDomainError(
          409,
          'NO_ELIGIBLE_CANDIDATES',
          'No unallocated eligible candidates found for allocation.',
        );
      }

      const capAggregate = capSummaryRes.rows.reduce(
        (acc, r) => {
          acc.totalSpare += r.total_capacity - r.allocated_general - r.allocated_accessible;
          acc.accessibleSpare += r.accessible_capacity - r.allocated_accessible;
          return acc;
        },
        { totalSpare: 0, accessibleSpare: 0 },
      );

      const capHash = crypto
        .createHash('sha256')
        .update(JSON.stringify(capSummaryRes.rows))
        .digest('hex');

      await client.query(
        `INSERT INTO examination.allocation_input_snapshots (
          id, run_mode, snapshot_hash, eligible_candidate_count, capacity_summary, frozen_at
         ) VALUES ($1::uuid, 'FULL_INITIAL', $2, $3, $4::jsonb, $5::timestamptz)`,
        [
          snapshotId,
          `pending-${snapshotId}`,
          totalCandidates,
          JSON.stringify(capAggregate),
          now.toISOString(),
        ],
      );

      // Freeze exact canonical ordering into immutable snapshot_items directly in SQL (single sort pass)
      await client.query(
        `INSERT INTO examination.allocation_snapshot_items (
          snapshot_id, seq_index, application_id, candidate_id, application_number,
          district_preferences, requires_accessible, submitted_at, allocation_version
         )
         SELECT
           $1::uuid,
           (ROW_NUMBER() OVER (
             ORDER BY
               (ec.ground_floor_required OR ec.scribe_extra_time_required) DESC,
               ec.submitted_at ASC,
               ec.application_number ASC,
               ec.application_id ASC
           ) - 1)::int,
           ec.application_id,
           ec.candidate_id,
           ec.application_number,
           ec.district_preferences,
           (ec.ground_floor_required OR ec.scribe_extra_time_required),
           ec.submitted_at,
           COALESCE((SELECT MAX(a.allocation_version) + 1 FROM examination.allocations a WHERE a.application_id = ec.application_id), 1)
         FROM examination.eligible_candidates ec
         WHERE ec.is_eligible = TRUE
           AND NOT EXISTS (
             SELECT 1 FROM examination.allocations a
             WHERE a.application_id = ec.application_id AND a.status = 'ACTIVE'
           )`,
        [snapshotId],
      );

      // Compute chunked deterministic Merkle hash over frozen items without single-string OOM
      const bucketRes = await client.query<{ bucket: number; bhash: string }>(
        `SELECT (seq_index / 10000)::int AS bucket,
                md5(string_agg(
                  application_id::text || '|' || requires_accessible::text || '|' || submitted_at::text,
                  E'\\n' ORDER BY seq_index ASC
                )) AS bhash
         FROM examination.allocation_snapshot_items
         WHERE snapshot_id = $1::uuid
         GROUP BY (seq_index / 10000)
         ORDER BY bucket ASC`,
        [snapshotId],
      );
      const snapHasher = crypto.createHash('sha256');
      for (const b of bucketRes.rows) {
        snapHasher.update(`${b.bucket}:${b.bhash}\n`);
      }
      snapHasher.update(`${capHash}::${snapshotId}`);
      const snapshotHash = snapHasher.digest('hex');

      await client.query(
        `UPDATE examination.allocation_input_snapshots SET snapshot_hash = $2 WHERE id = $1::uuid`,
        [snapshotId, snapshotHash],
      );

      await client.query(
        `INSERT INTO examination.allocation_runs (
          id, snapshot_id, run_mode, status, total_candidates, started_at
         ) VALUES ($1::uuid, $2::uuid, 'FULL_INITIAL', 'PENDING', $3, $4::timestamptz)`,
        [runId, snapshotId, totalCandidates, now.toISOString()],
      );

      await enqueueOutboxEvent(client, 'examination', {
        aggregateType: 'AllocationRun',
        aggregateId: runId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: 'examination.allocation.run_requested',
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          producer: 'examination-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `alloc-req:${runId}`,
          payload: { runId, snapshotId, runMode: 'FULL_INITIAL', totalCandidates },
        },
      });

      await client.query(
        `INSERT INTO examination.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, correlation_id, trace_id, occurred_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [
          actor.sub,
          actor.role,
          'ALLOCATION_RUN_REQUESTED',
          'AllocationRun',
          runId,
          JSON.stringify({ snapshotId, totalCandidates }),
          actor.correlationId,
          actor.traceId,
          now.toISOString(),
        ],
      );

      return { runId, snapshotId, snapshotHash, totalCandidates };
    });

    this.onOutboxQueued?.();
    return result;
  }

  /**
   * Cancels an examination centre with mandatory compatibility feasibility check (Correction #5 + Scenario 3).
   */
  async cancelCentre(
    centreId: string,
    reason: string,
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    const out = await withTransaction(this.pool, async (client) => {
      const now = this.clock.now();
      const centreRes = await client.query<{
        id: string;
        centre_code: string;
        name: string;
        is_active: boolean;
        status: string;
      }>(
        `SELECT id, centre_code, name, is_active, status
         FROM examination.exam_centres
         WHERE id = $1::uuid
         FOR UPDATE`,
        [centreId],
      );
      const centre = centreRes.rows[0];
      if (!centre) {
        throw new ExaminationDomainError(404, 'CENTRE_NOT_FOUND', 'Examination centre not found.');
      }
      if (!centre.is_active || centre.status === 'CANCELLED') {
        throw new ExaminationDomainError(
          409,
          'CENTRE_ALREADY_CANCELLED',
          'Centre is already cancelled.',
        );
      }

      // 1. Deactivate centre
      await client.query(
        `UPDATE examination.exam_centres
         SET is_active = FALSE, status = 'CANCELLED', cancelled_reason = $2, cancelled_at = $3::timestamptz
         WHERE id = $1::uuid`,
        [centreId, reason, now.toISOString()],
      );

      // 2. Fetch active allocations currently at this centre
      const affectedRes = await client.query<{
        id: string;
        application_id: string;
        candidate_id: string;
        allocation_version: number;
        is_accessible_seat: boolean;
        application_number: string;
        district_preferences: string[];
        submitted_at: Date;
      }>(
        `SELECT a.id, a.application_id, a.candidate_id, a.allocation_version, a.is_accessible_seat,
                ec.application_number, ec.district_preferences, ec.submitted_at
         FROM examination.allocations a
         JOIN examination.eligible_candidates ec ON ec.application_id = a.application_id
         WHERE a.centre_id = $1::uuid AND a.status = 'ACTIVE'
         ORDER BY a.is_accessible_seat DESC, ec.submitted_at ASC, ec.application_number ASC, a.application_id ASC
         FOR UPDATE OF a`,
        [centreId],
      );

      const affected = affectedRes.rows;
      if (affected.length === 0) {
        await enqueueOutboxEvent(client, 'examination', {
          aggregateType: 'ExamCentre',
          aggregateId: centreId,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.CENTRE_CANCELLED,
            schemaVersion: 1,
            occurredAt: now.toISOString(),
            producer: 'examination-service',
            correlationId: actor.correlationId,
            traceId: actor.traceId,
            idempotencyKey: `centre-cancel:${centreId}`,
            payload: {
              cancelledCentreId: centreId,
              centreCode: centre.centre_code,
              affectedCount: 0,
              affectedApplicationIds: [],
              reallocationStatus: 'NONE_AFFECTED',
              cancelledAt: now.toISOString(),
            },
          },
        });
        return { outcome: 'CANCELLED_NO_AFFECTED' as const, centre, affectedCount: 0 };
      }

      // 3. Perform dry-run feasibility check on all remaining active centres
      const feasibility = await this.evaluateCohortFeasibility(
        client,
        affected.map((r) => ({
          applicationId: r.application_id,
          candidateId: r.candidate_id,
          applicationNumber: r.application_number,
          districtPreferences: Array.isArray(r.district_preferences) ? r.district_preferences : [],
          requiresAccessible: r.is_accessible_seat,
          submittedAtMs: r.submitted_at.getTime(),
          allocationVersion: r.allocation_version + 1,
        })),
      );

      const affectedIds = affected.map((r) => r.id);
      const affectedAppIds = affected.map((r) => r.application_id);
      const affectedAccessible = affected.filter((r) => r.is_accessible_seat).length;

      if (!feasibility.feasible) {
        // Explicit Operational Halt (Correction #5)
        await client.query(
          `UPDATE examination.allocations
           SET status = 'SUSPENDED_CAPACITY_SHORTFALL'
           WHERE id = ANY($1::uuid[])`,
          [affectedIds],
        );

        const exceptionId = crypto.randomUUID();
        const excRes = await client.query(
          `INSERT INTO examination.capacity_exceptions (
            id, cancelled_centre_id, affected_total, affected_accessible,
            available_total, available_accessible, shortfall_total, shortfall_accessible,
            resolution_status, details, created_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, 'OPEN', $9::jsonb, $10::timestamptz)
           RETURNING *`,
          [
            exceptionId,
            centreId,
            affected.length,
            affectedAccessible,
            feasibility.availableTotal,
            feasibility.availableAccessible,
            feasibility.shortfallTotal,
            feasibility.shortfallAccessible,
            JSON.stringify({ reason, unassignedCount: feasibility.unassignedCount }),
            now.toISOString(),
          ],
        );

        await enqueueOutboxEvent(client, 'examination', {
          aggregateType: 'ExamCentre',
          aggregateId: centreId,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.CENTRE_CANCELLED,
            schemaVersion: 1,
            occurredAt: now.toISOString(),
            producer: 'examination-service',
            correlationId: actor.correlationId,
            traceId: actor.traceId,
            idempotencyKey: `centre-cancel:${centreId}`,
            payload: {
              cancelledCentreId: centreId,
              centreCode: centre.centre_code,
              affectedCount: affected.length,
              affectedApplicationIds: affectedAppIds,
              reallocationStatus: 'CAPACITY_SHORTFALL_HALTED',
              capacityExceptionId: exceptionId,
              cancelledAt: now.toISOString(),
            },
          },
        });

        await enqueueOutboxEvent(client, 'examination', {
          aggregateType: 'CapacityException',
          aggregateId: exceptionId,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.CAPACITY_SHORTFALL_DETECTED,
            schemaVersion: 1,
            occurredAt: now.toISOString(),
            producer: 'examination-service',
            correlationId: actor.correlationId,
            traceId: actor.traceId,
            idempotencyKey: `shortfall:${exceptionId}`,
            payload: {
              exceptionId,
              cancelledCentreId: centreId,
              shortfallTotal: feasibility.shortfallTotal,
              shortfallAccessible: feasibility.shortfallAccessible,
            },
          },
        });

        await client.query(
          `INSERT INTO examination.audit_logs (
            actor_id, actor_role, action, target_type, target_id,
            after_digest, reason, correlation_id, trace_id, occurred_at
          ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
          [
            actor.sub,
            actor.role,
            'CENTRE_CANCELLED_CAPACITY_SHORTFALL',
            'ExamCentre',
            centreId,
            JSON.stringify({
              exceptionId,
              shortfallTotal: feasibility.shortfallTotal,
              shortfallAccessible: feasibility.shortfallAccessible,
            }),
            reason,
            actor.correlationId,
            actor.traceId,
            now.toISOString(),
          ],
        );

        return {
          outcome: 'SHORTFALL' as const,
          centre,
          capacityException: excRes.rows[0],
        };
      }

      // 4. Compatible capacity sufficient -> Mark REALLOCATION_REQUIRED and queue incremental run
      await client.query(
        `UPDATE examination.allocations
         SET status = 'REALLOCATION_REQUIRED'
         WHERE id = ANY($1::uuid[])`,
        [affectedIds],
      );

      const { snapshotId, runId } = await this.freezeIncrementalCohortRun(
        client,
        affected.map((r) => ({
          applicationId: r.application_id,
          candidateId: r.candidate_id,
          applicationNumber: r.application_number,
          districtPreferences: r.district_preferences,
          requiresAccessible: r.is_accessible_seat,
          submittedAt: r.submitted_at,
          allocationVersion: r.allocation_version + 1,
        })),
        actor,
      );

      await enqueueOutboxEvent(client, 'examination', {
        aggregateType: 'ExamCentre',
        aggregateId: centreId,
        envelope: {
          eventId: crypto.randomUUID(),
          eventType: EVENT_TYPES.CENTRE_CANCELLED,
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          producer: 'examination-service',
          correlationId: actor.correlationId,
          traceId: actor.traceId,
          idempotencyKey: `centre-cancel:${centreId}`,
          payload: {
            cancelledCentreId: centreId,
            centreCode: centre.centre_code,
            affectedCount: affected.length,
            affectedApplicationIds: affectedAppIds,
            reallocationStatus: 'QUEUED',
            reallocationRunId: runId,
            cancelledAt: now.toISOString(),
          },
        },
      });

      await client.query(
        `INSERT INTO examination.audit_logs (
          actor_id, actor_role, action, target_type, target_id,
          after_digest, reason, correlation_id, trace_id, occurred_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
        [
          actor.sub,
          actor.role,
          'CENTRE_CANCELLED_REALLOCATING',
          'ExamCentre',
          centreId,
          JSON.stringify({ affectedCount: affected.length, reallocationRunId: runId, snapshotId }),
          reason,
          actor.correlationId,
          actor.traceId,
          now.toISOString(),
        ],
      );

      return {
        outcome: 'REALLOCATING' as const,
        centre,
        affectedCount: affected.length,
        reallocationRunId: runId,
      };
    });

    this.onOutboxQueued?.();

    if (out.outcome === 'SHORTFALL') {
      throw new ExaminationDomainError(
        409,
        'CAPACITY_SHORTFALL_EXCEPTION',
        'Centre cancelled, but remaining compatible capacity is insufficient. Affected seats suspended pending capacity addition.',
        out.capacityException,
      );
    }

    return out;
  }

  async retryCapacityException(
    exceptionId: string,
    actor: { sub: string; role: string; correlationId: string; traceId: string },
  ) {
    const out = await withTransaction(this.pool, async (client) => {
      const excRes = await client.query<{
        id: string;
        cancelled_centre_id: string;
        resolution_status: string;
      }>(
        `SELECT id, cancelled_centre_id, resolution_status
         FROM examination.capacity_exceptions WHERE id = $1::uuid FOR UPDATE`,
        [exceptionId],
      );
      const exc = excRes.rows[0];
      if (!exc) {
        throw new ExaminationDomainError(
          404,
          'EXCEPTION_NOT_FOUND',
          'Capacity exception not found.',
        );
      }
      if (exc.resolution_status === 'RESOLVED') {
        throw new ExaminationDomainError(
          409,
          'EXCEPTION_ALREADY_RESOLVED',
          'Capacity exception already resolved.',
        );
      }

      const suspendedRes = await client.query<{
        id: string;
        application_id: string;
        candidate_id: string;
        allocation_version: number;
        is_accessible_seat: boolean;
        application_number: string;
        district_preferences: string[];
        submitted_at: Date;
      }>(
        `SELECT a.id, a.application_id, a.candidate_id, a.allocation_version, a.is_accessible_seat,
                ec.application_number, ec.district_preferences, ec.submitted_at
         FROM examination.allocations a
         JOIN examination.eligible_candidates ec ON ec.application_id = a.application_id
         WHERE a.centre_id = $1::uuid AND a.status = 'SUSPENDED_CAPACITY_SHORTFALL'
         ORDER BY a.is_accessible_seat DESC, ec.submitted_at ASC, ec.application_number ASC, a.application_id ASC
         FOR UPDATE OF a`,
        [exc.cancelled_centre_id],
      );

      const suspended = suspendedRes.rows;
      const feasibility = await this.evaluateCohortFeasibility(
        client,
        suspended.map((r) => ({
          applicationId: r.application_id,
          candidateId: r.candidate_id,
          applicationNumber: r.application_number,
          districtPreferences: Array.isArray(r.district_preferences) ? r.district_preferences : [],
          requiresAccessible: r.is_accessible_seat,
          submittedAtMs: r.submitted_at.getTime(),
          allocationVersion: r.allocation_version + 1,
        })),
      );

      if (!feasibility.feasible) {
        throw new ExaminationDomainError(
          409,
          'CAPACITY_STILL_INSUFFICIENT',
          'Remaining compatible capacity is still insufficient to reallocate suspended candidates.',
          feasibility,
        );
      }

      await client.query(
        `UPDATE examination.allocations SET status = 'REALLOCATION_REQUIRED' WHERE id = ANY($1::uuid[])`,
        [suspended.map((s) => s.id)],
      );

      const { runId } = await this.freezeIncrementalCohortRun(
        client,
        suspended.map((r) => ({
          applicationId: r.application_id,
          candidateId: r.candidate_id,
          applicationNumber: r.application_number,
          districtPreferences: r.district_preferences,
          requiresAccessible: r.is_accessible_seat,
          submittedAt: r.submitted_at,
          allocationVersion: r.allocation_version + 1,
        })),
        actor,
      );

      await client.query(
        `UPDATE examination.capacity_exceptions
         SET resolution_status = 'RESOLVED', resolved_at = $2::timestamptz
         WHERE id = $1::uuid`,
        [exceptionId, this.clock.now().toISOString()],
      );

      return {
        exceptionId,
        resolved: true,
        affectedCount: suspended.length,
        reallocationRunId: runId,
      };
    });

    this.onOutboxQueued?.();
    return out;
  }

  private async evaluateCohortFeasibility(
    client: PoolClient,
    cohort: AllocationCandidateInput[],
  ): Promise<{
    feasible: boolean;
    availableTotal: number;
    availableAccessible: number;
    shortfallTotal: number;
    shortfallAccessible: number;
    unassignedCount: number;
  }> {
    const districtsRes = await client.query<{
      code: string;
      region_order: number;
      adjacency_order: string[];
    }>(
      `SELECT code, region_order, adjacency_order FROM examination.districts ORDER BY region_order ASC`,
    );

    const slotsRes = await client.query<{
      centre_id: string;
      centre_code: string;
      district_code: string;
      shift_id: string;
      shift_code: string;
      shift_order: number;
      total_capacity: number;
      accessible_capacity: number;
      allocated_general: number;
      allocated_accessible: number;
    }>(
      `SELECT csc.centre_id, ec.centre_code, ec.district_code,
              csc.shift_id, es.shift_code, es.shift_order,
              csc.total_capacity, csc.accessible_capacity,
              csc.allocated_general, csc.allocated_accessible
       FROM examination.centre_shift_capacities csc
       JOIN examination.exam_centres ec ON ec.id = csc.centre_id
       JOIN examination.exam_shifts es ON es.id = csc.shift_id
       WHERE ec.is_active = TRUE
       ORDER BY ec.centre_code ASC, es.shift_order ASC`,
    );

    const districts: DistrictAdjacency[] = districtsRes.rows.map((d) => ({
      code: d.code,
      regionOrder: d.region_order,
      adjacencyOrder: Array.isArray(d.adjacency_order) ? d.adjacency_order : [],
    }));

    const slots: CentreShiftSlot[] = slotsRes.rows.map((s) => ({
      centreId: s.centre_id,
      centreCode: s.centre_code,
      districtCode: s.district_code,
      shiftId: s.shift_id,
      shiftCode: s.shift_code,
      shiftOrder: s.shift_order,
      totalCapacity: s.total_capacity,
      accessibleCapacity: s.accessible_capacity,
      allocatedGeneral: s.allocated_general,
      allocatedAccessible: s.allocated_accessible,
    }));

    let availableTotal = 0;
    let availableAccessible = 0;
    for (const s of slots) {
      availableTotal += Math.max(0, s.totalCapacity - s.allocatedGeneral - s.allocatedAccessible);
      availableAccessible += Math.max(0, s.accessibleCapacity - s.allocatedAccessible);
    }

    const dryRun = runDeterministicAllocation({ candidates: cohort, slots, districts });
    const reqAccessible = cohort.filter((c) => c.requiresAccessible).length;

    return {
      feasible: dryRun.feasible,
      availableTotal,
      availableAccessible,
      shortfallTotal: Math.max(0, cohort.length - availableTotal),
      shortfallAccessible: Math.max(0, reqAccessible - availableAccessible),
      unassignedCount: dryRun.unassigned.length,
    };
  }

  private async freezeIncrementalCohortRun(
    client: PoolClient,
    cohort: Array<{
      applicationId: string;
      candidateId: string;
      applicationNumber: string;
      districtPreferences: unknown;
      requiresAccessible: boolean;
      submittedAt: Date;
      allocationVersion: number;
    }>,
    actor: { correlationId: string; traceId: string },
  ): Promise<{ snapshotId: string; runId: string }> {
    const snapshotId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const now = this.clock.now();
    const snapshotHash = crypto
      .createHash('sha256')
      .update(`${snapshotId}:${cohort.map((c) => c.applicationId).join(',')}`)
      .digest('hex');

    await client.query(
      `INSERT INTO examination.allocation_input_snapshots (
        id, run_mode, snapshot_hash, eligible_candidate_count, capacity_summary, frozen_at
       ) VALUES ($1::uuid, 'INCREMENTAL_REALLOCATION', $2, $3, $4::jsonb, $5::timestamptz)`,
      [
        snapshotId,
        snapshotHash,
        cohort.length,
        JSON.stringify({ cohortSize: cohort.length }),
        now.toISOString(),
      ],
    );

    const snapIds = cohort.map(() => snapshotId);
    const seqs = cohort.map((_, idx) => idx);
    const appIds = cohort.map((c) => c.applicationId);
    const candIds = cohort.map((c) => c.candidateId);
    const appNums = cohort.map((c) => c.applicationNumber);
    const prefs = cohort.map((c) => JSON.stringify(c.districtPreferences));
    const accFlags = cohort.map((c) => c.requiresAccessible);
    const subs = cohort.map((c) => c.submittedAt.toISOString());
    const vers = cohort.map((c) => c.allocationVersion);

    await client.query(
      `INSERT INTO examination.allocation_snapshot_items (
        snapshot_id, seq_index, application_id, candidate_id, application_number,
        district_preferences, requires_accessible, submitted_at, allocation_version
       )
       SELECT t.sid, t.seq, t.aid, t.cid, t.anum, t.prefs::jsonb, t.acc, t.sub, t.ver
       FROM UNNEST($1::uuid[], $2::int[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::boolean[], $8::timestamptz[], $9::int[])
         AS t(sid, seq, aid, cid, anum, prefs, acc, sub, ver)`,
      [snapIds, seqs, appIds, candIds, appNums, prefs, accFlags, subs, vers],
    );

    await client.query(
      `INSERT INTO examination.allocation_runs (
        id, snapshot_id, run_mode, status, total_candidates, started_at
       ) VALUES ($1::uuid, $2::uuid, 'INCREMENTAL_REALLOCATION', 'PENDING', $3, $4::timestamptz)`,
      [runId, snapshotId, cohort.length, now.toISOString()],
    );

    await enqueueOutboxEvent(client, 'examination', {
      aggregateType: 'AllocationRun',
      aggregateId: runId,
      envelope: {
        eventId: crypto.randomUUID(),
        eventType: 'examination.allocation.run_requested',
        schemaVersion: 1,
        occurredAt: now.toISOString(),
        producer: 'examination-service',
        correlationId: actor.correlationId,
        traceId: actor.traceId,
        idempotencyKey: `alloc-req:${runId}`,
        payload: {
          runId,
          snapshotId,
          runMode: 'INCREMENTAL_REALLOCATION',
          totalCandidates: cohort.length,
        },
      },
    });

    return { snapshotId, runId };
  }

  /**
   * Idempotently projects confirmed applications into eligible_candidates
   * (reconciles candidates whose payment completed before examination consumers started).
   */
  async syncConfirmedApplications(
    rows: Array<{
      applicationId: string;
      candidateId: string;
      applicationNumber: string;
      districtPreferences: unknown;
      groundFloorRequired: boolean;
      scribeExtraTimeRequired: boolean;
      submittedAt: Date;
    }>,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const nowIso = this.clock.now().toISOString();
    const appIds = rows.map((r) => r.applicationId);
    const candIds = rows.map((r) => r.candidateId);
    const appNums = rows.map((r) => r.applicationNumber);
    const prefs = rows.map((r) =>
      JSON.stringify(Array.isArray(r.districtPreferences) ? r.districtPreferences : []),
    );
    const gfFlags = rows.map((r) => r.groundFloorRequired);
    const scribeFlags = rows.map((r) => r.scribeExtraTimeRequired);
    const submitted = rows.map((r) => r.submittedAt.toISOString());

    await this.pool.query(
      `INSERT INTO examination.eligible_candidates (
        application_id, candidate_id, application_number, district_preferences,
        ground_floor_required, scribe_extra_time_required, submitted_at, is_eligible, updated_at
       )
       SELECT t.aid, t.cid, t.anum, t.prefs::jsonb, t.gf, t.st, t.sub, TRUE, $8::timestamptz
       FROM UNNEST($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::boolean[], $6::boolean[], $7::timestamptz[])
         AS t(aid, cid, anum, prefs, gf, st, sub)
       ON CONFLICT (application_id) DO UPDATE SET
         application_number = EXCLUDED.application_number,
         district_preferences = EXCLUDED.district_preferences,
         ground_floor_required = EXCLUDED.ground_floor_required,
         scribe_extra_time_required = EXCLUDED.scribe_extra_time_required,
         submitted_at = EXCLUDED.submitted_at,
         is_eligible = TRUE,
         updated_at = EXCLUDED.updated_at`,
      [appIds, candIds, appNums, prefs, gfFlags, scribeFlags, submitted, nowIso],
    );
    return rows.length;
  }
}

/**
 * Out-of-order resilient event projection for eligible_candidates in examination schema.
 */
export async function handleExaminationEligibilityEvent(
  txClient: PoolClient,
  eventType: string,
  payload: Record<string, unknown>,
  clock: Clock,
): Promise<void> {
  const nowIso = clock.now().toISOString();

  if (eventType === EVENT_TYPES.APPLICATION_SUBMITTED) {
    const applicationId = String(payload.applicationId ?? '');
    const candidateId = String(payload.candidateId ?? '');
    const applicationNumber = String(payload.applicationNumber ?? '');
    const prefs = Array.isArray(payload.districtPreferences) ? payload.districtPreferences : [];
    const accObj = (payload.accessibilitySnapshot ?? {}) as {
      groundFloor?: boolean;
      scribeExtraTime?: boolean;
    };
    const submittedAt = typeof payload.submittedAt === 'string' ? payload.submittedAt : nowIso;
    const isEligible = payload.status === 'PAYMENT_CONFIRMED';

    if (!applicationId || !candidateId || !applicationNumber) return;

    await txClient.query(
      `INSERT INTO examination.eligible_candidates (
        application_id, candidate_id, application_number, district_preferences,
        ground_floor_required, scribe_extra_time_required, submitted_at, is_eligible, updated_at
       ) VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5, $6, $7::timestamptz, $8, $9::timestamptz)
       ON CONFLICT (application_id) DO UPDATE SET
         application_number = EXCLUDED.application_number,
         district_preferences = EXCLUDED.district_preferences,
         ground_floor_required = EXCLUDED.ground_floor_required,
         scribe_extra_time_required = EXCLUDED.scribe_extra_time_required,
         submitted_at = EXCLUDED.submitted_at,
         is_eligible = examination.eligible_candidates.is_eligible OR EXCLUDED.is_eligible,
         updated_at = EXCLUDED.updated_at`,
      [
        applicationId,
        candidateId,
        applicationNumber,
        JSON.stringify(prefs),
        Boolean(accObj.groundFloor),
        Boolean(accObj.scribeExtraTime),
        submittedAt,
        isEligible,
        nowIso,
      ],
    );
  } else if (eventType === EVENT_TYPES.PAYMENT_SUCCEEDED && payload.purpose === 'APPLICATION_FEE') {
    const applicationId = String(payload.applicationId ?? '');
    const candidateId = String(payload.candidateId ?? '');
    if (!applicationId || !candidateId) return;

    await txClient.query(
      `INSERT INTO examination.eligible_candidates (
        application_id, candidate_id, application_number, district_preferences,
        ground_floor_required, scribe_extra_time_required, submitted_at, is_eligible, updated_at
       ) VALUES ($1::uuid, $2::uuid, $3, '["DIST-01","DIST-02","DIST-03"]'::jsonb, FALSE, FALSE, $4::timestamptz, TRUE, $4::timestamptz)
       ON CONFLICT (application_id) DO UPDATE SET
         is_eligible = TRUE,
         updated_at = EXCLUDED.updated_at`,
      [applicationId, candidateId, `PENDING-${applicationId.slice(0, 8)}`, nowIso],
    );
  }
}
