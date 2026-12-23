import crypto from 'node:crypto';
import { EVENT_TYPES } from '@pariksha/contracts';
import {
  enqueueOutboxEvent,
  withAdvisoryLock,
  withTransaction,
  type Pool,
} from '@pariksha/database';
import type { Logger, ServiceMetrics } from '@pariksha/observability';
import type { Clock } from '@pariksha/shared-config';
import {
  runDeterministicAllocation,
  type AllocationCandidateInput,
  type CentreShiftSlot,
  type DistrictAdjacency,
} from './allocator.js';

export interface AllocationRunResult {
  runId: string;
  status: 'COMPLETED' | 'FAILED';
  assignedCount: number;
  outputResultHash: string | null;
  batchesProcessed: number;
}

export interface AllocationWorkerOptions {
  batchSize?: number;
  /** Optional deterministic crash injection hook for testing worker SIGKILL / mid-run failure */
  afterBatchCommit?: (batchIndex: number, processedSoFar: number) => Promise<void> | void;
}

export class AllocationWorkerProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics?: ServiceMetrics,
    private readonly onOutboxQueued?: () => void,
  ) {}

  async processRun(runId: string, options?: AllocationWorkerOptions): Promise<AllocationRunResult> {
    return withAdvisoryLock(
      this.pool,
      'allocation:global',
      () => this.executeRunLocked(runId, options),
      { waitMs: 5_000 },
    );
  }

  private async executeRunLocked(
    runId: string,
    options?: AllocationWorkerOptions,
  ): Promise<AllocationRunResult> {
    const batchSize = options?.batchSize ?? 5_000;

    // 1. Mark run RUNNING and load run metadata
    const runMeta = await withTransaction(this.pool, async (client) => {
      const res = await client.query<{
        id: string;
        snapshot_id: string;
        run_mode: string;
        status: string;
        total_candidates: number;
        last_processed_index: number;
        output_result_hash: string | null;
      }>(
        `SELECT id, snapshot_id, run_mode, status, total_candidates, last_processed_index, output_result_hash
         FROM examination.allocation_runs
         WHERE id = $1::uuid
         FOR UPDATE`,
        [runId],
      );

      const row = res.rows[0];
      if (!row) {
        throw new Error(`AllocationRun ${runId} not found.`);
      }
      if (row.status === 'COMPLETED') {
        return row;
      }

      await client.query(
        `UPDATE examination.allocation_runs SET status = 'RUNNING', error_message = NULL WHERE id = $1::uuid`,
        [runId],
      );
      return row;
    });

    if (runMeta.status === 'COMPLETED') {
      return {
        runId,
        status: 'COMPLETED',
        assignedCount: runMeta.total_candidates,
        outputResultHash: runMeta.output_result_hash,
        batchesProcessed: 0,
      };
    }

    // 2. Load district adjacency and active centre-shift capacities
    const districtsRes = await this.pool.query<{
      code: string;
      region_order: number;
      adjacency_order: string[];
    }>(
      `SELECT code, region_order, adjacency_order FROM examination.districts ORDER BY region_order ASC`,
    );

    const districts: DistrictAdjacency[] = districtsRes.rows.map((d) => ({
      code: d.code,
      regionOrder: d.region_order,
      adjacencyOrder: Array.isArray(d.adjacency_order) ? d.adjacency_order : [],
    }));

    let cursorIndex = runMeta.last_processed_index;
    let batchesProcessed = 0;

    try {
      while (cursorIndex < runMeta.total_candidates) {
        const nextUpper = cursorIndex + batchSize;

        const batchItemsRes = await this.pool.query<{
          seq_index: number;
          application_id: string;
          candidate_id: string;
          application_number: string;
          district_preferences: string[];
          requires_accessible: boolean;
          submitted_at: Date;
          allocation_version: number;
        }>(
          `SELECT seq_index, application_id, candidate_id, application_number,
                  district_preferences, requires_accessible, submitted_at, allocation_version
           FROM examination.allocation_snapshot_items
           WHERE snapshot_id = $1::uuid AND seq_index >= $2 AND seq_index < $3
           ORDER BY seq_index ASC`,
          [runMeta.snapshot_id, cursorIndex, nextUpper],
        );

        if (batchItemsRes.rows.length === 0) {
          break;
        }

        const batchCandidates: AllocationCandidateInput[] = batchItemsRes.rows.map((r) => ({
          applicationId: r.application_id,
          candidateId: r.candidate_id,
          applicationNumber: r.application_number,
          districtPreferences: Array.isArray(r.district_preferences) ? r.district_preferences : [],
          requiresAccessible: r.requires_accessible,
          submittedAtMs: r.submitted_at.getTime(),
          allocationVersion: r.allocation_version,
        }));

        await withTransaction(this.pool, async (client) => {
          // Lock active centre_shift_capacities deterministically during batch commit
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
             ORDER BY ec.centre_code ASC, es.shift_order ASC
             FOR UPDATE OF csc`,
          );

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

          const result = runDeterministicAllocation({
            candidates: batchCandidates,
            slots,
            districts,
            alreadySorted: true,
            seqOffset: cursorIndex,
          });

          if (!result.feasible) {
            throw new Error(
              `Allocation batch starting at ${cursorIndex} ran out of compatible capacity (${result.unassigned.length} unassigned).`,
            );
          }

          // Mark superseded allocations on incremental reallocation before inserting new ACTIVE rows
          if (runMeta.run_mode === 'INCREMENTAL_REALLOCATION') {
            const appIds = result.assignments.map((a) => a.applicationId);
            await client.query(
              `UPDATE examination.allocations
               SET status = 'REALLOCATED_SUPERSEDED'
               WHERE application_id = ANY($1::uuid[])
                 AND status IN ('REALLOCATION_REQUIRED', 'SUSPENDED_CAPACITY_SHORTFALL')`,
              [appIds],
            );
          }

          // Bulk UNNEST insert for high-throughput 900k batch persistence
          const ids = result.assignments.map(() => crypto.randomUUID());
          const appIds = result.assignments.map((a) => a.applicationId);
          const candIds = result.assignments.map((a) => a.candidateId);
          const centreIds = result.assignments.map((a) => a.centreId);
          const shiftIds = result.assignments.map((a) => a.shiftId);
          const seatNums = result.assignments.map((a) => a.seatNumber);
          const versions = result.assignments.map((a) => a.allocationVersion);
          const accessFlags = result.assignments.map((a) => a.isAccessibleSeat);

          const insertedRes = await client.query<{ application_id: string }>(
            `INSERT INTO examination.allocations (
              id, run_id, application_id, candidate_id, centre_id, shift_id,
              seat_number, allocation_version, is_accessible_seat, status, allocated_at
            )
            SELECT
              t.id, $1::uuid, t.app_id, t.cand_id, t.centre_id, t.shift_id,
              t.seat_no, t.ver, t.acc_flag, 'ACTIVE', $10::timestamptz
            FROM UNNEST(
              $2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[],
              $6::uuid[], $7::int[], $8::int[], $9::boolean[]
            ) AS t(id, app_id, cand_id, centre_id, shift_id, seat_no, ver, acc_flag)
            ON CONFLICT (application_id, allocation_version) DO NOTHING
            RETURNING application_id`,
            [
              runId,
              ids,
              appIds,
              candIds,
              centreIds,
              shiftIds,
              seatNums,
              versions,
              accessFlags,
              this.clock.now().toISOString(),
            ],
          );

          // Apply atomic capacity increments ONLY for newly inserted allocations
          const insertedAppIds = new Set(insertedRes.rows.map((r) => r.application_id));
          if (insertedAppIds.size > 0) {
            const deltaMap = new Map<
              string,
              { centreId: string; shiftId: string; addedGeneral: number; addedAccessible: number }
            >();
            for (const assignment of result.assignments) {
              if (!insertedAppIds.has(assignment.applicationId)) continue;
              const slotKey = `${assignment.centreId}:${assignment.shiftId}`;
              const curr = deltaMap.get(slotKey) ?? {
                centreId: assignment.centreId,
                shiftId: assignment.shiftId,
                addedGeneral: 0,
                addedAccessible: 0,
              };
              if (assignment.isAccessibleSeat) curr.addedAccessible += 1;
              else curr.addedGeneral += 1;
              deltaMap.set(slotKey, curr);
            }
            const realDeltas = Array.from(deltaMap.values());
            if (realDeltas.length > 0) {
              await client.query(
                `UPDATE examination.centre_shift_capacities csc
                 SET allocated_general = csc.allocated_general + d.add_gen,
                     allocated_accessible = csc.allocated_accessible + d.add_acc
                 FROM UNNEST($1::uuid[], $2::uuid[], $3::int[], $4::int[])
                   AS d(centre_id, shift_id, add_gen, add_acc)
                 WHERE csc.centre_id = d.centre_id AND csc.shift_id = d.shift_id`,
                [
                  realDeltas.map((d) => d.centreId),
                  realDeltas.map((d) => d.shiftId),
                  realDeltas.map((d) => d.addedGeneral),
                  realDeltas.map((d) => d.addedAccessible),
                ],
              );
            }
          }

          const lastItem = batchCandidates[batchCandidates.length - 1]!;
          const nextProcessedIndex = cursorIndex + batchCandidates.length;

          await client.query(
            `UPDATE examination.allocation_runs
             SET last_processed_index = GREATEST(last_processed_index, $2),
                 last_application_id = $3::uuid
             WHERE id = $1::uuid`,
            [runId, nextProcessedIndex, lastItem.applicationId],
          );

          cursorIndex = nextProcessedIndex;
        });

        batchesProcessed += 1;
        await options?.afterBatchCommit?.(batchesProcessed, cursorIndex);
      }

      // 3. Mandatory Final Validation Stage inside PostgreSQL
      const finalResult = await withTransaction(this.pool, async (client) => {
        await client.query(
          `UPDATE examination.allocation_runs SET status = 'VALIDATING' WHERE id = $1::uuid`,
          [runId],
        );

        const countRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(DISTINCT application_id)::text AS cnt
           FROM examination.allocations
           WHERE run_id = $1::uuid AND status = 'ACTIVE'`,
          [runId],
        );
        const assignedCount = Number(countRes.rows[0]?.cnt ?? 0);
        if (assignedCount !== runMeta.total_candidates) {
          throw new Error(
            `Final validation failed for run ${runId}: expected ${runMeta.total_candidates} active allocations, found ${assignedCount}.`,
          );
        }

        const violationRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM examination.centre_shift_capacities
           WHERE allocated_accessible > accessible_capacity
              OR allocated_general + allocated_accessible > total_capacity`,
        );
        if (Number(violationRes.rows[0]?.cnt ?? 0) > 0) {
          throw new Error(`Final validation detected capacity invariant breach.`);
        }

        // Deterministic chunked Merkle output hash (128 buckets -> ~5KB over wire vs 900k joined rows)
        const bucketHashRes = await client.query<{ bucket: number; bhash: string }>(
          `SELECT bucket,
                  md5(string_agg(
                    application_id::text || '|' || centre_id::text || '|' || shift_id::text || '|' || seat_number::text || '|' || allocation_version::text || '|' || is_accessible_seat::text,
                    E'\\n' ORDER BY application_id ASC
                  )) AS bhash
           FROM (
             SELECT application_id, centre_id, shift_id, seat_number, allocation_version, is_accessible_seat,
                    (abs(hashtext(application_id::text)) % 128)::int AS bucket
             FROM examination.allocations
             WHERE run_id = $1::uuid AND status = 'ACTIVE'
           ) sub
           GROUP BY bucket
           ORDER BY bucket ASC`,
          [runId],
        );

        const hash = crypto.createHash('sha256');
        for (const b of bucketHashRes.rows) {
          hash.update(`${b.bucket}:${b.bhash}\n`);
        }
        const outputHash = hash.digest('hex');
        const now = this.clock.now();

        await client.query(
          `UPDATE examination.allocation_runs
           SET status = 'COMPLETED',
               output_result_hash = $2,
               validated_at = $3::timestamptz,
               completed_at = $3::timestamptz
           WHERE id = $1::uuid`,
          [runId, outputHash, now.toISOString()],
        );

        await enqueueOutboxEvent(client, 'examination', {
          aggregateType: 'AllocationRun',
          aggregateId: runId,
          envelope: {
            eventId: crypto.randomUUID(),
            eventType: EVENT_TYPES.ALLOCATION_ASSIGNED,
            schemaVersion: 1,
            occurredAt: now.toISOString(),
            producer: 'allocation-worker',
            correlationId: runId,
            traceId: runId,
            idempotencyKey: `alloc-run:${runId}`,
            payload: {
              runId,
              runMode: runMeta.run_mode,
              assignedCount,
              outputResultHash: outputHash,
              completedAt: now.toISOString(),
            },
          },
        });

        await client.query(
          `INSERT INTO examination.audit_logs (
            actor_id, actor_role, action, target_type, target_id,
            after_digest, correlation_id, trace_id, occurred_at
          ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
          [
            'allocation-worker',
            'SYSTEM_WORKER',
            'ALLOCATION_RUN_COMPLETED',
            'AllocationRun',
            runId,
            JSON.stringify({ assignedCount, outputResultHash: outputHash }),
            runId,
            runId,
            now.toISOString(),
          ],
        );

        return { assignedCount, outputHash };
      });

      this.onOutboxQueued?.();
      this.logger.info(
        {
          runId,
          assignedCount: finalResult.assignedCount,
          outputResultHash: finalResult.outputHash,
        },
        'Allocation run completed and validated',
      );

      this.metrics?.eventsProcessedTotal.inc({
        service: 'allocation-worker',
        event_type: EVENT_TYPES.ALLOCATION_ASSIGNED,
        outcome: 'processed',
      });

      return {
        runId,
        status: 'COMPLETED',
        assignedCount: finalResult.assignedCount,
        outputResultHash: finalResult.outputHash,
        batchesProcessed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.pool.query(
        `UPDATE examination.allocation_runs SET status = 'FAILED', error_message = $2 WHERE id = $1::uuid`,
        [runId, msg.slice(0, 1000)],
      );
      throw err;
    }
  }
}
