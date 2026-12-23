import { truncateAsMigrator } from '../helpers/db-admin.js';
import { describe, expect, it } from 'vitest';
import { AllocationWorkerProcessor } from '@pariksha/allocation-worker';
import { EVENT_TYPES } from '@pariksha/contracts';
import { createPgPool } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock } from '@pariksha/shared-config';
import { ExaminationService } from '../../backend/services/candidate-exam-service/src/modules/examination/service.js';

/**
 * Repeatable Scenario 3 Runner (Examination Scope):
 * "An examination centre cancels. Candidates are reallocated (incrementally without disturbing unaffected centres)
 *  and centre.cancelled event is published for Admit Card invalidation."
 */
describe('Scenario 3 — Examination Centre Cancellation & Incremental Cohort Reallocation', () => {
  it('reallocates only cancelled centre cohort to v2 seats while leaving unaffected centres untouched', async () => {
    const examDbUrl =
      process.env.DATABASE_URL_EXAMINATION ??
      'postgresql://svc_examination:dev_exam_change_me@localhost:5433/pariksha_hub?schema=examination';
    const examPool = createPgPool(examDbUrl, 5);
    const clock = new SystemClock();
    const logger = createLogger('scenario-03', 'silent');
    const metrics = createServiceMetrics('scenario-03');
    const examService = new ExaminationService(examPool, clock);
    const worker = new AllocationWorkerProcessor(examPool, clock, logger, metrics);
    const actor = { sub: 's3-admin', role: 'EXAM_ADMIN', correlationId: 's3', traceId: 's3' };

    try {
      await truncateAsMigrator(`
        TRUNCATE TABLE
          examination.allocations,
          examination.capacity_exceptions,
          examination.allocation_runs,
          examination.allocation_snapshot_items,
          examination.allocation_input_snapshots,
          examination.eligible_candidates,
          examination.centre_shift_capacities,
          examination.exam_centres,
          examination.exam_shifts,
          examination.districts,
          examination.outbox_events,
          examination.processed_events
        CASCADE
      `);

      // Seed 3 districts, 2 centres each (6 centres * 3 shifts * 30 cap = 540 total seats)
      await examService.seedNetwork(
        {
          districtCount: 3,
          centresPerDistrict: 2,
          totalCapacityPerSlot: 30,
          accessibleCapacityPerSlot: 5,
        },
        actor,
      );

      // Seed 240 candidates (plenty of spare capacity in remaining 5 centres = 450 seats)
      await examService.seedEligibleCandidates({
        count: 240,
        districtCount: 3,
        accessibleRatio: 0.05,
        appNumberPrefix: 'PHS3',
      });

      const initialRun = await examService.createInitialAllocationRun(actor);
      const initialOut = await worker.processRun(initialRun.runId, { batchSize: 100 });
      expect(initialOut.assignedCount).toBe(240);

      // Pick CTR-DIST-01-01 and count affected vs unaffected allocations
      const c1Res = await examPool.query<{ id: string }>(
        `SELECT id FROM examination.exam_centres WHERE centre_code = 'CTR-DIST-01-01'`,
      );
      const c1Id = c1Res.rows[0]!.id;

      const beforeAffected = await examPool.query<{ application_id: string }>(
        `SELECT application_id FROM examination.allocations WHERE centre_id = $1::uuid AND status = 'ACTIVE'`,
        [c1Id],
      );
      const affectedCount = beforeAffected.rows.length;
      expect(affectedCount).toBeGreaterThan(0);

      const beforeUnaffected = await examPool.query<{
        application_id: string;
        centre_id: string;
        shift_id: string;
        seat_number: number;
      }>(
        `SELECT application_id, centre_id, shift_id, seat_number
         FROM examination.allocations
         WHERE centre_id <> $1::uuid AND status = 'ACTIVE'
         ORDER BY application_id ASC`,
        [c1Id],
      );

      // Cancel CTR-DIST-01-01
      const cancelRes = await examService.cancelCentre(c1Id, 'Structural audit closure', actor);
      expect(cancelRes.outcome).toBe('REALLOCATING');
      expect(cancelRes.affectedCount).toBe(affectedCount);

      // Verify centre.cancelled outbox event created for Admit Card invalidation
      const cancelEvent = await examPool.query<{
        payload: { affectedApplicationIds: string[]; reallocationStatus: string };
      }>(
        `SELECT payload FROM examination.outbox_events WHERE event_type = $1 AND aggregate_id = $2`,
        [EVENT_TYPES.CENTRE_CANCELLED, c1Id],
      );
      expect(cancelEvent.rows).toHaveLength(1);
      expect(cancelEvent.rows[0]!.payload.reallocationStatus).toBe('QUEUED');
      expect(cancelEvent.rows[0]!.payload.affectedApplicationIds).toHaveLength(affectedCount);

      // Execute incremental reallocation worker
      const reallocOut = await worker.processRun(cancelRes.reallocationRunId!, { batchSize: 100 });
      expect(reallocOut.status).toBe('COMPLETED');
      expect(reallocOut.assignedCount).toBe(affectedCount);

      // Verify:
      // 1. Total ACTIVE allocations still exactly 240, NONE on cancelled centre
      const activeTotal = await examPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM examination.allocations WHERE status = 'ACTIVE'`,
      );
      expect(Number(activeTotal.rows[0]?.cnt)).toBe(240);

      const onCancelled = await examPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM examination.allocations WHERE centre_id = $1::uuid AND status = 'ACTIVE'`,
        [c1Id],
      );
      expect(Number(onCancelled.rows[0]?.cnt)).toBe(0);

      // 2. Affected candidates moved to allocationVersion = 2; old v1 became REALLOCATED_SUPERSEDED
      const superseded = await examPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM examination.allocations WHERE status = 'REALLOCATED_SUPERSEDED' AND allocation_version = 1`,
      );
      expect(Number(superseded.rows[0]?.cnt)).toBe(affectedCount);

      const v2Active = await examPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM examination.allocations WHERE status = 'ACTIVE' AND allocation_version = 2`,
      );
      expect(Number(v2Active.rows[0]?.cnt)).toBe(affectedCount);

      // 3. Unaffected candidates kept their EXACT original v1 seat untouched
      const afterUnaffected = await examPool.query<{
        application_id: string;
        centre_id: string;
        shift_id: string;
        seat_number: number;
      }>(
        `SELECT application_id, centre_id, shift_id, seat_number
         FROM examination.allocations
         WHERE status = 'ACTIVE' AND allocation_version = 1
         ORDER BY application_id ASC`,
      );
      expect(afterUnaffected.rows).toEqual(beforeUnaffected.rows);
    } finally {
      await examPool.end();
    }
  }, 30_000);
});
