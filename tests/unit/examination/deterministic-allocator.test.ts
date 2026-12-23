import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  runDeterministicAllocation,
  type AllocationCandidateInput,
  type CentreShiftSlot,
  type DistrictAdjacency,
} from '@pariksha/allocation-worker';

describe('Examination Allocation Unit & Property Tests — Deterministic Allocation Engine', () => {
  it('breaks ties deterministically by accessibility, submittedAt, applicationNumber, and applicationId', () => {
    const districts: DistrictAdjacency[] = [
      { code: 'DIST-01', regionOrder: 1, adjacencyOrder: ['DIST-02'] },
      { code: 'DIST-02', regionOrder: 2, adjacencyOrder: ['DIST-01'] },
    ];
    const slots: CentreShiftSlot[] = [
      {
        centreId: 'c1',
        centreCode: 'CTR-01',
        districtCode: 'DIST-01',
        shiftId: 's1',
        shiftCode: 'SHIFT-1',
        shiftOrder: 1,
        totalCapacity: 2,
        accessibleCapacity: 1,
        allocatedGeneral: 0,
        allocatedAccessible: 0,
      },
      {
        centreId: 'c2',
        centreCode: 'CTR-02',
        districtCode: 'DIST-02',
        shiftId: 's1',
        shiftCode: 'SHIFT-1',
        shiftOrder: 1,
        totalCapacity: 2,
        accessibleCapacity: 1,
        allocatedGeneral: 0,
        allocatedAccessible: 0,
      },
    ];

    const candidates: AllocationCandidateInput[] = [
      {
        applicationId: '00000000-0000-4000-8000-000000000003',
        candidateId: 'cand-3',
        applicationNumber: 'PH2026-000003',
        districtPreferences: ['DIST-01', 'DIST-02', 'DIST-02'],
        requiresAccessible: false,
        submittedAtMs: 1000, // Earlier than cand-1, NOT accessible
      },
      {
        applicationId: '00000000-0000-4000-8000-000000000002',
        candidateId: 'cand-2',
        applicationNumber: 'PH2026-000002',
        districtPreferences: ['DIST-01', 'DIST-02', 'DIST-02'],
        requiresAccessible: false,
        submittedAtMs: 2000, // Later than cand-3
      },
      {
        applicationId: '00000000-0000-4000-8000-000000000001',
        candidateId: 'cand-1',
        applicationNumber: 'PH2026-000001',
        districtPreferences: ['DIST-01', 'DIST-02', 'DIST-02'],
        requiresAccessible: true, // Accessibility cohort goes first even if submitted later!
        submittedAtMs: 3000,
      },
    ];

    const res = runDeterministicAllocation({ candidates, slots, districts });
    expect(res.feasible).toBe(true);
    expect(res.assignments).toHaveLength(3);

    const byApp = new Map(res.assignments.map((a) => [a.applicationId, a]));
    // Accessible cand-1 got DIST-01 accessible seat #1
    expect(byApp.get('00000000-0000-4000-8000-000000000001')?.centreCode).toBe('CTR-01');
    expect(byApp.get('00000000-0000-4000-8000-000000000001')?.isAccessibleSeat).toBe(true);
    // Earlier general cand-3 got remaining DIST-01 seat #2
    expect(byApp.get('00000000-0000-4000-8000-000000000003')?.centreCode).toBe('CTR-01');
    // Later general cand-2 spilled cleanly to pref2 DIST-02
    expect(byApp.get('00000000-0000-4000-8000-000000000002')?.centreCode).toBe('CTR-02');
  });

  it('satisfies capacity, uniqueness, accessibility, and shuffle-invariance across 100 randomized property runs', () => {
    const scenarioArb = fc.integer({ min: 2, max: 6 }).chain((numDistricts) =>
      fc.record({
        numDistricts: fc.constant(numDistricts),
        centresPerDistrict: fc.integer({ min: 1, max: 3 }),
        capTotal: fc.integer({ min: 2, max: 18 }),
        capAccRatio: fc.integer({ min: 0, max: 5 }),
        candidates: fc.array(
          fc.record({
            p1: fc.integer({ min: 0, max: numDistricts - 1 }),
            p2: fc.integer({ min: 0, max: numDistricts - 1 }),
            p3: fc.integer({ min: 0, max: numDistricts - 1 }),
            requiresAccessible: fc.boolean(),
            submittedOffset: fc.integer({ min: 0, max: 100_000 }),
          }),
          { minLength: 1, maxLength: 120 },
        ),
      }),
    );

    fc.assert(
      fc.property(scenarioArb, (cfg) => {
        const districts: DistrictAdjacency[] = Array.from({ length: cfg.numDistricts }, (_, i) => ({
          code: `DIST-${String(i + 1).padStart(2, '0')}`,
          regionOrder: i + 1,
          adjacencyOrder: [`DIST-${String(((i + 1) % cfg.numDistricts) + 1).padStart(2, '0')}`],
        }));

        const slots: CentreShiftSlot[] = [];
        const shifts = [
          { id: 's1', code: 'SHIFT-1', order: 1 },
          { id: 's2', code: 'SHIFT-2', order: 2 },
        ];
        for (const d of districts) {
          for (let c = 1; c <= cfg.centresPerDistrict; c += 1) {
            const cId = `${d.code}-C${c}`;
            const accCap = Math.min(cfg.capTotal, cfg.capAccRatio);
            for (const sh of shifts) {
              slots.push({
                centreId: cId,
                centreCode: cId,
                districtCode: d.code,
                shiftId: sh.id,
                shiftCode: sh.code,
                shiftOrder: sh.order,
                totalCapacity: cfg.capTotal,
                accessibleCapacity: accCap,
                allocatedGeneral: 0,
                allocatedAccessible: 0,
              });
            }
          }
        }

        const candidates: AllocationCandidateInput[] = cfg.candidates.map((c, idx) => ({
          applicationId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
          candidateId: `cand-${idx + 1}`,
          applicationNumber: `PH2026-${String(idx + 1).padStart(6, '0')}`,
          districtPreferences: [
            districts[c.p1]!.code,
            districts[c.p2]!.code,
            districts[c.p3]!.code,
          ],
          requiresAccessible: c.requiresAccessible,
          submittedAtMs: 1_700_000_000_000 + c.submittedOffset,
        }));

        const run1 = runDeterministicAllocation({ candidates, slots, districts });
        const reversed = [...candidates].reverse();
        const run2 = runDeterministicAllocation({ candidates: reversed, slots, districts });

        // 1. Determinism regardless of input order
        expect(run1.outputResultHash).toBe(run2.outputResultHash);

        // 2. Zero capacity or accessibility violations even when candidate count exceeds total capacity
        expect(run1.validationSummary.overbookedSlotsCount).toBe(0);
        expect(run1.validationSummary.accessibleViolationsCount).toBe(0);

        for (const s of run1.updatedSlots) {
          expect(s.allocatedGeneral + s.allocatedAccessible).toBeLessThanOrEqual(s.totalCapacity);
          expect(s.allocatedAccessible).toBeLessThanOrEqual(s.accessibleCapacity);
        }

        // 3. No duplicate application or seat collisions
        const seenApps = new Set(run1.assignments.map((a) => a.applicationId));
        expect(seenApps.size).toBe(run1.assignments.length);
        const seenSeats = new Set(
          run1.assignments.map((a) => `${a.centreId}::${a.shiftId}::${a.seatNumber}`),
        );
        expect(seenSeats.size).toBe(run1.assignments.length);
      }),
      { numRuns: 100 },
    );
  });
});
