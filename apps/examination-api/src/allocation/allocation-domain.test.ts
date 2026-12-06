import test from "node:test";
import assert from "node:assert/strict";
import { allocateSeats, hashAllocationInput, type AllocationInput } from "./allocation-domain.js";
const sample: AllocationInput = { examDate: "2026-12-20", capacities: [{ centerId: "north", shiftId: "am", general: 1, groundOnly: 1, scribeOnly: 1, dual: 1 }], applicants: [
  { candidateId: "both", applicationTime: "2026-01-01T00:00:00Z", preferences: ["north","east","west"], shiftId: "am", needsGroundFloor: true, requiresScribe: true },
  { candidateId: "ground", applicationTime: "2026-01-02T00:00:00Z", preferences: ["north","east","west"], shiftId: "am", needsGroundFloor: true, requiresScribe: false },
  { candidateId: "scribe", applicationTime: "2026-01-03T00:00:00Z", preferences: ["north","east","west"], shiftId: "am", needsGroundFloor: false, requiresScribe: true },
  { candidateId: "flex", applicationTime: "2026-01-04T00:00:00Z", preferences: ["north","east","west"], shiftId: "am", needsGroundFloor: false, requiresScribe: false },
]};
test("allocation satisfies accessibility and seat capacity", () => { const r = allocateSeats(sample); assert.equal(r.unassigned.length, 0); assert.deepEqual(r.assignments.map(x => x.seatClass).sort(), ["dual","general","ground","scribe"]); assert.equal(r.assignments.find(x => x.candidateId === "both")?.seatClass, "dual"); });
test("input ordering cannot change snapshot or assignments", () => { const a = allocateSeats(sample); const b = allocateSeats({ ...sample, applicants: [...sample.applicants].reverse(), capacities: [...sample.capacities].reverse() }); assert.equal(hashAllocationInput(sample), hashAllocationInput({ ...sample, applicants: [...sample.applicants].reverse() })); assert.deepEqual(a.assignments, b.assignments); });
test("does not allocate a mobility applicant to an inaccessible seat", () => { const r = allocateSeats({ ...sample, applicants: [sample.applicants[1]], capacities: [{ centerId: "north", shiftId: "am", general: 4, groundOnly: 0, scribeOnly: 0, dual: 0 }] }); assert.deepEqual(r.unassigned, ["ground"]); });

test("moves to the second preference only after the first has no eligible seat", () => {
  const input: AllocationInput = { examDate: "2026-12-20", applicants: [{ candidateId: "candidate", applicationTime: "2026-01-01T00:00:00Z", preferences: ["full", "open", "last"], shiftId: "am", needsGroundFloor: false, requiresScribe: false }], capacities: [{ centerId: "full", shiftId: "am", general: 0, groundOnly: 0, scribeOnly: 0, dual: 0 }, { centerId: "open", shiftId: "am", general: 1, groundOnly: 0, scribeOnly: 0, dual: 0 }] };
  const result = allocateSeats(input); assert.equal(result.assignments[0]?.centerId, "open"); assert.equal(result.assignments[0]?.preferenceRank, 2);
});
test("allocates dual-access seats to applicants with both requirements first", () => {
  const input: AllocationInput = { examDate: "2026-12-20", applicants: [
    { candidateId: "ground-first", applicationTime: "2026-01-01T00:00:00Z", preferences: ["only", "next", "last"], shiftId: "am", needsGroundFloor: true, requiresScribe: false },
    { candidateId: "both-later", applicationTime: "2026-01-02T00:00:00Z", preferences: ["only", "next", "last"], shiftId: "am", needsGroundFloor: true, requiresScribe: true },
  ], capacities: [{ centerId: "only", shiftId: "am", general: 0, groundOnly: 0, scribeOnly: 0, dual: 1 }] };
  const result = allocateSeats(input); assert.equal(result.assignments.find((a) => a.candidateId === "both-later")?.seatClass, "dual"); assert.deepEqual(result.unassigned, ["ground-first"]);
});