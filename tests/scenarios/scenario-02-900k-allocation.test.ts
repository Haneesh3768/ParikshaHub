import { truncateAsMigrator } from '../helpers/db-admin.js';
import { describe, expect, it } from 'vitest';
import {
  AllocationWorkerProcessor,
  runDeterministicAllocation,
  type AllocationCandidateInput,
  type CentreShiftSlot,
  type DistrictAdjacency,
} from '@pariksha/allocation-worker';
import { createPgPool } from '@pariksha/database';
import { createLogger, createServiceMetrics } from '@pariksha/observability';
import { SystemClock, getScaleProfile } from '@pariksha/shared-config';
import { ExaminationService } from '../../backend/services/candidate-exam-service/src/modules/examination/service.js';

/**
 * Repeatable Scenario 2 Runner:
 * "Allocate 900,000 candidates without exceeding capacity and produce identical results on repeated runs."
 */
describe('Scenario 2 — 900,000-Candidate Deterministic Allocation & Zero Overbooking', () => {
  const fullProfile = getScaleProfile('FULL');

  it('allocates 900,000 candidates in memory across 450 centres / 30 districts / 3 shifts with identical hash on shuffled repeat', () => {
    expect(fullProfile.candidateCount).toBe(900_000);
    expect(fullProfile.centreCount).toBe(450);
    expect(fullProfile.districtCount).toBe(30);
    expect(fullProfile.shiftCount).toBe(3);

    const districts: DistrictAdjacency[] = Array.from({ length: 30 }, (_, i) => ({
      code: `DIST-${String(i + 1).padStart(2, '0')}`,
      regionOrder: i + 1,
      adjacencyOrder: [`DIST-${String(((i + 1) % 30) + 1).padStart(2, '0')}`],
    }));

    // 450 centres * 3 shifts = 1,350 slots @ 700 seats/slot (945,000 total capacity; 47,250 accessible)
    const slots: CentreShiftSlot[] = [];
    for (let dIdx = 0; dIdx < 30; dIdx += 1) {
      const distCode = districts[dIdx]!.code;
      for (let c = 1; c <= 15; c += 1) {
        const centreCode = `CTR-${distCode}-${String(c).padStart(2, '0')}`;
        for (let sh = 1; sh <= 3; sh += 1) {
          slots.push({
            centreId: `${centreCode}-S${sh}`,
            centreCode,
            districtCode: distCode,
            shiftId: `SHIFT-${sh}`,
            shiftCode: `SHIFT-${sh}`,
            shiftOrder: sh,
            totalCapacity: 700,
            accessibleCapacity: 35,
            allocatedGeneral: 0,
            allocatedAccessible: 0,
          });
        }
      }
    }

    const baseTimeMs = 1_760_000_000_000;
    const candidates: AllocationCandidateInput[] = Array.from({ length: 900_000 }, (_, i) => {
      const d1 = districts[i % 30]!.code;
      const d2 = districts[(i + 1) % 30]!.code;
      const d3 = districts[(i + 2) % 30]!.code;
      return {
        applicationId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        candidateId: `cand-${i + 1}`,
        applicationNumber: `PH2026-${String(i + 1).padStart(7, '0')}`,
        districtPreferences: [d1, d2, d3],
        requiresAccessible: i % 50 === 0, // 18,000 accessible candidates
        submittedAtMs: baseTimeMs + i * 5,
      };
    });

    const run1 = runDeterministicAllocation({ candidates, slots, districts });
    expect(run1.feasible).toBe(true);
    expect(run1.validationSummary.assignedCount).toBe(900_000);
    expect(run1.validationSummary.accessibleAssignedCount).toBe(18_000);
    expect(run1.validationSummary.overbookedSlotsCount).toBe(0);
    expect(run1.validationSummary.accessibleViolationsCount).toBe(0);

    // Repeat with reversed input order -> MUST produce byte-for-byte identical outputResultHash
    const reversedCandidates = [...candidates].reverse();
    const run2 = runDeterministicAllocation({ candidates: reversedCandidates, slots, districts });
    expect(run2.outputResultHash).toBe(run1.outputResultHash);
  }, 60_000);

  it('executes PostgreSQL snapshot, checkpointed worker batches, and deterministic repeated DB run across 450 centres / 30 districts', async () => {
    const examDbUrl =
      process.env.DATABASE_URL_EXAMINATION ??
      'postgresql://svc_examination:dev_exam_change_me@localhost:5433/pariksha_hub?schema=examination';
    const dbScale = (process.env.SCENARIO2_DB_SCALE ?? 'MEDIUM').toUpperCase();
    const dbCandidateCount = dbScale === 'FULL' ? 900_000 : dbScale === 'SMOKE' ? 1_000 : 50_000;
    const examPool = createPgPool(examDbUrl, 10);
    const clock = new SystemClock();
    const logger = createLogger('scenario-02-db', 'silent');
    const metrics = createServiceMetrics('scenario-02-db');
    const examService = new ExaminationService(examPool, clock);
    const worker = new AllocationWorkerProcessor(examPool, clock, logger, metrics);
    const actor = { sub: 's2-admin', role: 'EXAM_ADMIN', correlationId: 's2', traceId: 's2' };

    const resetExaminationState = async () => {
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
    };

    try {
      await resetExaminationState();

      // Seed 30 districts * 15 centres * 3 shifts = 1,350 slots @ 700 cap / 35 accessible
      const net = await examService.seedNetwork(
        {
          districtCount: 30,
          centresPerDistrict: 15,
          totalCapacityPerSlot: 700,
          accessibleCapacityPerSlot: 35,
        },
        actor,
      );
      expect(net).toEqual({ districts: 30, shifts: 3, centres: 450, slots: 1350 });

      const seeded = await examService.seedEligibleCandidates({
        count: dbCandidateCount,
        districtCount: 30,
        accessibleRatio: 0.02,
        appNumberPrefix: 'PHS2DB',
      });
      expect(seeded.inserted).toBe(dbCandidateCount);

      // Run 1: Freeze snapshot & execute checkpointed batches
      const t0 = performance.now();
      const run1Meta = await examService.createInitialAllocationRun(actor);
      expect(run1Meta.totalCandidates).toBe(dbCandidateCount);
      const tSnap = performance.now();
      const res1 = await worker.processRun(run1Meta.runId, { batchSize: 10_000 });
      const tRun1 = performance.now();
      expect(res1.status).toBe('COMPLETED');
      expect(res1.assignedCount).toBe(dbCandidateCount);
      expect(res1.outputResultHash).toBeTruthy();

      // Verify zero overbooking in PostgreSQL centre_shift_capacities
      const capCheck = await examPool.query<{
        total_alloc: string;
        acc_alloc: string;
        violations: string;
      }>(`
        SELECT
          SUM(allocated_general + allocated_accessible)::text AS total_alloc,
          SUM(allocated_accessible)::text AS acc_alloc,
          COUNT(*) FILTER (
            WHERE allocated_accessible > accessible_capacity
               OR allocated_general + allocated_accessible > total_capacity
          )::text AS violations
        FROM examination.centre_shift_capacities
      `);
      expect(Number(capCheck.rows[0]?.total_alloc)).toBe(dbCandidateCount);
      expect(Number(capCheck.rows[0]?.violations)).toBe(0);

      // Run 2: Reset allocations & capacities ONLY (keeping the exact same frozen snapshot_items!)
      // and execute a second independent allocation_run against the identical snapshot
      await truncateAsMigrator(`TRUNCATE TABLE examination.allocations CASCADE`);
      await examPool.query(
        `UPDATE examination.centre_shift_capacities SET allocated_general = 0, allocated_accessible = 0`,
      );

      const run2Id = '22222222-2222-4222-8222-222222222222';
      await examPool.query(
        `INSERT INTO examination.allocation_runs (id, snapshot_id, run_mode, status, total_candidates)
         SELECT $1::uuid, snapshot_id, 'FULL_INITIAL', 'PENDING', total_candidates
         FROM examination.allocation_runs WHERE id = $2::uuid`,
        [run2Id, run1Meta.runId],
      );

      const tRun2Start = performance.now();
      const res2 = await worker.processRun(run2Id, { batchSize: 10_000 });
      const tRun2End = performance.now();
      console.info(
        `[Scenario 2 DB Scale=${dbScale} (${dbCandidateCount})] snapshotMs=${Math.round(tSnap - t0)}, run1Ms=${Math.round(tRun1 - tSnap)}, run2Ms=${Math.round(tRun2End - tRun2Start)}`,
      );
      expect(res2.status).toBe('COMPLETED');
      expect(res2.assignedCount).toBe(dbCandidateCount);
      expect(res2.outputResultHash).toBe(res1.outputResultHash);

      await resetExaminationState();
    } finally {
      await examPool.end();
    }
  }, 300_000);
});
