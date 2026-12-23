import crypto from 'node:crypto';

export interface AllocationCandidateInput {
  applicationId: string;
  candidateId: string;
  applicationNumber: string;
  districtPreferences: string[];
  requiresAccessible: boolean;
  submittedAtMs: number;
  allocationVersion?: number;
}

export interface CentreShiftSlot {
  centreId: string;
  centreCode: string;
  districtCode: string;
  shiftId: string;
  shiftCode: string;
  shiftOrder: number;
  totalCapacity: number;
  accessibleCapacity: number;
  allocatedGeneral: number;
  allocatedAccessible: number;
}

export interface DistrictAdjacency {
  code: string;
  regionOrder: number;
  adjacencyOrder: string[];
}

export interface AssignedSeat {
  applicationId: string;
  candidateId: string;
  centreId: string;
  centreCode: string;
  shiftId: string;
  shiftCode: string;
  seatNumber: number;
  allocationVersion: number;
  isAccessibleSeat: boolean;
}

export interface SlotDelta {
  centreId: string;
  shiftId: string;
  addedGeneral: number;
  addedAccessible: number;
}

export interface AllocationEngineResult {
  feasible: boolean;
  assignments: AssignedSeat[];
  unassigned: AllocationCandidateInput[];
  slotDeltas: SlotDelta[];
  updatedSlots: CentreShiftSlot[];
  outputResultHash: string;
  validationSummary: {
    totalInputCandidates: number;
    assignedCount: number;
    unassignedCount: number;
    accessibleAssignedCount: number;
    overbookedSlotsCount: number;
    accessibleViolationsCount: number;
  };
}

/**
 * Canonical deterministic comparator (Correction #4):
 * 1. Accessibility cohort first (requiresAccessible = true before false)
 * 2. Application submission timestamp ascending
 * 3. Application number ascending
 * 4. Application UUID ascending (final stable tie-breaker)
 */
export function compareAllocationCandidates(
  a: AllocationCandidateInput,
  b: AllocationCandidateInput,
): number {
  if (a.requiresAccessible !== b.requiresAccessible) {
    return a.requiresAccessible ? -1 : 1;
  }
  if (a.submittedAtMs !== b.submittedAtMs) {
    return a.submittedAtMs - b.submittedAtMs;
  }
  if (a.applicationNumber !== b.applicationNumber) {
    return a.applicationNumber < b.applicationNumber ? -1 : 1;
  }
  if (a.applicationId !== b.applicationId) {
    return a.applicationId < b.applicationId ? -1 : 1;
  }
  return 0;
}

export function computeAllocationHash(assignments: readonly AssignedSeat[]): string {
  const sorted = [...assignments].sort((a, b) =>
    a.applicationId < b.applicationId ? -1 : a.applicationId > b.applicationId ? 1 : 0,
  );
  const hash = crypto.createHash('sha256');
  for (const item of sorted) {
    hash.update(
      `${item.applicationId}|${item.centreCode}|${item.shiftCode}|${item.seatNumber}|${item.allocationVersion}|${item.isAccessibleSeat ? '1' : '0'}\n`,
    );
  }
  return hash.digest('hex');
}

/**
 * Pure, deterministic O(N + S log S) allocator using per-(district, shiftOrder) cursors.
 * Does not mutate caller inputs; guarantees identical outputs for identical snapshots
 * regardless of input array shuffling.
 */
export function runDeterministicAllocation(params: {
  candidates: readonly AllocationCandidateInput[];
  slots: readonly CentreShiftSlot[];
  districts: readonly DistrictAdjacency[];
  alreadySorted?: boolean;
  seqOffset?: number;
}): AllocationEngineResult {
  const orderedCandidates = params.alreadySorted
    ? [...params.candidates]
    : [...params.candidates].sort(compareAllocationCandidates);

  const workingSlots: CentreShiftSlot[] = params.slots
    .map((s) => ({ ...s }))
    .sort((a, b) => {
      if (a.districtCode !== b.districtCode) return a.districtCode < b.districtCode ? -1 : 1;
      if (a.centreCode !== b.centreCode) return a.centreCode < b.centreCode ? -1 : 1;
      return a.shiftOrder - b.shiftOrder;
    });

  const initialBySlotKey = new Map<string, { gen: number; acc: number }>();
  for (const s of workingSlots) {
    initialBySlotKey.set(`${s.centreId}::${s.shiftId}`, {
      gen: s.allocatedGeneral,
      acc: s.allocatedAccessible,
    });
  }

  const orderedDistricts = [...params.districts].sort((a, b) => {
    if (a.regionOrder !== b.regionOrder) return a.regionOrder - b.regionOrder;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
  const districtMap = new Map(orderedDistricts.map((d) => [d.code, d]));

  // Discover distinct sorted shiftOrders
  const shiftOrders = Array.from(new Set(workingSlots.map((s) => s.shiftOrder))).sort(
    (a, b) => a - b,
  );
  const shiftCount = Math.max(1, shiftOrders.length);

  // Index slots by districtCode -> shiftOrder -> sorted CentreShiftSlot[]
  const slotsByDistrictShift = new Map<string, Map<number, CentreShiftSlot[]>>();
  for (const slot of workingSlots) {
    let shiftMap = slotsByDistrictShift.get(slot.districtCode);
    if (!shiftMap) {
      shiftMap = new Map();
      slotsByDistrictShift.set(slot.districtCode, shiftMap);
    }
    let arr = shiftMap.get(slot.shiftOrder);
    if (!arr) {
      arr = [];
      shiftMap.set(slot.shiftOrder, arr);
    }
    arr.push(slot);
  }

  // O(1) amortized cursors per (districtCode, shiftOrder, passType)
  const accessCursors = new Map<string, number>();
  const generalCursors = new Map<string, number>();

  // Cache deterministic spillover district search chain per primary district
  const spilloverCache = new Map<string, string[]>();
  const getSpilloverDistricts = (primaryDistrict: string | undefined): string[] => {
    const cacheKey = primaryDistrict ?? '__DEFAULT__';
    const cached = spilloverCache.get(cacheKey);
    if (cached) return cached;

    const target = primaryDistrict ? districtMap.get(primaryDistrict) : undefined;
    const chain: string[] = [];
    const seen = new Set<string>();

    if (target) {
      for (const adj of target.adjacencyOrder) {
        if (!seen.has(adj) && districtMap.has(adj)) {
          seen.add(adj);
          chain.push(adj);
        }
      }
      const targetOrder = target.regionOrder;
      const remaining = [...orderedDistricts].sort((a, b) => {
        const diff = Math.abs(a.regionOrder - targetOrder) - Math.abs(b.regionOrder - targetOrder);
        if (diff !== 0) return diff;
        return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
      });
      for (const d of remaining) {
        if (!seen.has(d.code)) {
          seen.add(d.code);
          chain.push(d.code);
        }
      }
    } else {
      for (const d of orderedDistricts) {
        chain.push(d.code);
      }
    }

    spilloverCache.set(cacheKey, chain);
    return chain;
  };

  const tryAllocateInSlotList = (
    districtCode: string,
    shiftOrder: number,
    requiresAccessible: boolean,
  ): CentreShiftSlot | null => {
    const list = slotsByDistrictShift.get(districtCode)?.get(shiftOrder);
    if (!list || list.length === 0) return null;

    const cursorMap = requiresAccessible ? accessCursors : generalCursors;
    const cursorKey = `${districtCode}::${shiftOrder}`;
    let idx = cursorMap.get(cursorKey) ?? 0;

    while (idx < list.length) {
      const slot = list[idx]!;
      const totalUsed = slot.allocatedAccessible + slot.allocatedGeneral;
      const hasTotalRoom = totalUsed < slot.totalCapacity;
      const hasAccessRoom =
        !requiresAccessible || slot.allocatedAccessible < slot.accessibleCapacity;

      if (hasTotalRoom && hasAccessRoom) {
        cursorMap.set(cursorKey, idx);
        return slot;
      }
      idx += 1;
    }

    cursorMap.set(cursorKey, idx);
    return null;
  };

  const assignments: AssignedSeat[] = [];
  const unassigned: AllocationCandidateInput[] = [];
  const baseOffset = params.seqOffset ?? 0;

  for (let i = 0; i < orderedCandidates.length; i += 1) {
    const candidate = orderedCandidates[i]!;
    const globalIdx = baseOffset + i;
    const preferredShiftStart = globalIdx % shiftCount;

    // Build candidate's deterministic district search list: preferences -> spillover
    const searchDistricts: string[] = [];
    const seenDistricts = new Set<string>();
    for (const pref of candidate.districtPreferences) {
      if (!seenDistricts.has(pref) && slotsByDistrictShift.has(pref)) {
        seenDistricts.add(pref);
        searchDistricts.push(pref);
      }
    }
    for (const fallback of getSpilloverDistricts(candidate.districtPreferences[0])) {
      if (!seenDistricts.has(fallback) && slotsByDistrictShift.has(fallback)) {
        seenDistricts.add(fallback);
        searchDistricts.push(fallback);
      }
    }

    let chosenSlot: CentreShiftSlot | null = null;
    for (const dCode of searchDistricts) {
      for (let sOffset = 0; sOffset < shiftOrders.length; sOffset += 1) {
        const shiftOrder = shiftOrders[(preferredShiftStart + sOffset) % shiftOrders.length]!;
        const found = tryAllocateInSlotList(dCode, shiftOrder, candidate.requiresAccessible);
        if (found) {
          chosenSlot = found;
          break;
        }
      }
      if (chosenSlot) break;
    }

    if (!chosenSlot) {
      unassigned.push(candidate);
      continue;
    }

    if (candidate.requiresAccessible) {
      chosenSlot.allocatedAccessible += 1;
    } else {
      chosenSlot.allocatedGeneral += 1;
    }
    const seatNumber = chosenSlot.allocatedAccessible + chosenSlot.allocatedGeneral;

    assignments.push({
      applicationId: candidate.applicationId,
      candidateId: candidate.candidateId,
      centreId: chosenSlot.centreId,
      centreCode: chosenSlot.centreCode,
      shiftId: chosenSlot.shiftId,
      shiftCode: chosenSlot.shiftCode,
      seatNumber,
      allocationVersion: candidate.allocationVersion ?? 1,
      isAccessibleSeat: candidate.requiresAccessible,
    });
  }

  // Final Validation Stage
  let overbookedSlotsCount = 0;
  let accessibleViolationsCount = 0;
  const slotDeltas: SlotDelta[] = [];

  for (const slot of workingSlots) {
    if (slot.allocatedAccessible + slot.allocatedGeneral > slot.totalCapacity) {
      overbookedSlotsCount += 1;
    }
    if (slot.allocatedAccessible > slot.accessibleCapacity) {
      accessibleViolationsCount += 1;
    }
    const init = initialBySlotKey.get(`${slot.centreId}::${slot.shiftId}`)!;
    const addedGeneral = slot.allocatedGeneral - init.gen;
    const addedAccessible = slot.allocatedAccessible - init.acc;
    if (addedGeneral !== 0 || addedAccessible !== 0) {
      slotDeltas.push({
        centreId: slot.centreId,
        shiftId: slot.shiftId,
        addedGeneral,
        addedAccessible,
      });
    }
  }

  const outputResultHash = computeAllocationHash(assignments);

  return {
    feasible:
      unassigned.length === 0 && overbookedSlotsCount === 0 && accessibleViolationsCount === 0,
    assignments,
    unassigned,
    slotDeltas,
    updatedSlots: workingSlots,
    outputResultHash,
    validationSummary: {
      totalInputCandidates: orderedCandidates.length,
      assignedCount: assignments.length,
      unassignedCount: unassigned.length,
      accessibleAssignedCount: assignments.filter((a) => a.isAccessibleSeat).length,
      overbookedSlotsCount,
      accessibleViolationsCount,
    },
  };
}
