import assert from "node:assert/strict";
const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const input = {
  examDate: "2026-12-20",
  capacities: [{ centerId: "north", shiftId: "am", general: 1, groundOnly: 1, scribeOnly: 1, dual: 1 }],
  applicants: [
    { candidateId: "both", applicationTime: "2026-01-01T00:00:00Z", preferences: ["north", "east", "west"], shiftId: "am", needsGroundFloor: true, requiresScribe: true },
    { candidateId: "ground", applicationTime: "2026-01-02T00:00:00Z", preferences: ["north", "east", "west"], shiftId: "am", needsGroundFloor: true, requiresScribe: false },
    { candidateId: "scribe", applicationTime: "2026-01-03T00:00:00Z", preferences: ["north", "east", "west"], shiftId: "am", needsGroundFloor: false, requiresScribe: true },
    { candidateId: "flex", applicationTime: "2026-01-04T00:00:00Z", preferences: ["north", "east", "west"], shiftId: "am", needsGroundFloor: false, requiresScribe: false },
  ],
};
const post = (body) => fetch(`${base}/allocation/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const first = await post(input); if (first.status !== 201) throw new Error(`allocation failed: ${await first.text()}`); const a = await first.json();
const second = await post({ ...input, applicants: [...input.applicants].reverse() }); assert.equal(second.status, 201); const b = await second.json();
assert.equal(a.runId, b.runId); assert.equal(a.inputHash, b.inputHash); assert.equal(b.reused, true);
const current = await fetch(`${base}/allocation/current`); assert.equal(current.status, 200); const snapshot = await current.json(); assert.equal(snapshot.run.id, a.runId); assert.equal(snapshot.assignments.length, 4);
const impossible = { ...input, applicants: [{ ...input.applicants[1], candidateId: "cannot-fit" }], capacities: [{ centerId: "north", shiftId: "am", general: 4, groundOnly: 0, scribeOnly: 0, dual: 0 }] };
const rejected = await post(impossible); assert.equal(rejected.status, 409); const afterReject = await fetch(`${base}/allocation/current`); assert.equal((await afterReject.json()).run.id, a.runId);
console.log(JSON.stringify({ status: "passed", runId: a.runId, inputHash: a.inputHash, assignments: snapshot.assignments.length, sameSnapshotReused: true, inaccessiblePlacementRejected: true }));

