import assert from "node:assert/strict";

const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const api = (path, options) => fetch(`${base}${path}`, options);
const waitFor = async (fn, timeoutMs = 90000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("timed out waiting for admit-card worker");
};
const suffix = `${Date.now()}`;
const closed = `cancelled-${suffix}`;
const alternate = `alternate-${suffix}`;
const control = `control-${suffix}`;
const candidateIds = [`move-access-${suffix}`, `move-general-${suffix}`, `keep-one-${suffix}`, `keep-two-${suffix}`];
const applicants = [
  { candidateId: candidateIds[0], applicationTime: "2026-01-01T00:00:00Z", preferences: [closed, alternate, control], shiftId: "am", needsGroundFloor: true, requiresScribe: false },
  { candidateId: candidateIds[1], applicationTime: "2026-01-02T00:00:00Z", preferences: [closed, alternate, control], shiftId: "am", needsGroundFloor: false, requiresScribe: false },
  { candidateId: candidateIds[2], applicationTime: "2026-01-03T00:00:00Z", preferences: [control, alternate, closed], shiftId: "am", needsGroundFloor: false, requiresScribe: false },
  { candidateId: candidateIds[3], applicationTime: "2026-01-04T00:00:00Z", preferences: [control, alternate, closed], shiftId: "am", needsGroundFloor: false, requiresScribe: false },
];
const allocationResponse = await api("/allocation/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ examDate: "2026-12-20", applicants, capacities: [
  { centerId: closed, shiftId: "am", general: 1, groundOnly: 1, scribeOnly: 0, dual: 0 },
  { centerId: alternate, shiftId: "am", general: 1, groundOnly: 1, scribeOnly: 0, dual: 0 },
  { centerId: control, shiftId: "am", general: 2, groundOnly: 0, scribeOnly: 0, dual: 0 },
] }) });
if (allocationResponse.status !== 201) throw new Error(`allocation failed: ${await allocationResponse.text()}`);
const initial = await allocationResponse.json();
const parentResponse = await api(`/allocation/runs/${initial.runId}`);
const parent = await parentResponse.json();
const beforeById = new Map(parent.assignments.map((a) => [a.candidateId, a]));
assert.equal(beforeById.get(candidateIds[0]).centerId, closed);
assert.equal(beforeById.get(candidateIds[1]).centerId, closed);
assert.equal(beforeById.get(candidateIds[2]).centerId, control);
assert.equal(beforeById.get(candidateIds[3]).centerId, control);
const enqueueResponse = await api("/admit-cards/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: initial.runId }) });
if (enqueueResponse.status !== 202) throw new Error(`enqueue failed: ${await enqueueResponse.text()}`);
const statusFor = async (candidateId, runId) => {
  const response = await api(`/admit-cards/status/${encodeURIComponent(candidateId)}?runId=${runId}`);
  return response.status === 200 ? response.json() : null;
};
const oldCards = await Promise.all(candidateIds.map((candidateId) => waitFor(async () => { const value = await statusFor(candidateId, initial.runId); return value?.card ? value : null; })));
assert.ok(oldCards.every((item) => item.card.version === 1));

const cancellationPath = `/allocation/runs/${initial.runId}/cancel-center`;
const cancelled = await api(cancellationPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ centerId: closed }) });
if (cancelled.status !== 201) throw new Error(`cancellation failed: ${await cancelled.text()}`);
const result = await cancelled.json();
assert.deepEqual(new Set(result.movedCandidateIds), new Set(candidateIds.slice(0, 2)));
assert.equal(result.notifications.length, 2);
assert.ok(result.notifications.every((notice) => notice.status === "pending"));
const repeat = await api(cancellationPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ centerId: closed }) });
assert.equal(repeat.status, 200);
assert.equal((await repeat.json()).run.id, result.run.id);

const currentResponse = await api(`/allocation/runs/${result.run.id}`);
const current = await currentResponse.json();
const currentById = new Map(current.assignments.map((a) => [a.candidateId, a]));
for (const candidateId of candidateIds.slice(2)) {
  const before = beforeById.get(candidateId);
  const after = currentById.get(candidateId);
  assert.deepEqual([after.centerId, after.shiftId, after.preferenceRank, after.seatClass], [before.centerId, before.shiftId, before.preferenceRank, before.seatClass]);
}
assert.deepEqual(currentById.get(candidateIds[0]).seatClass, "ground");
assert.deepEqual(currentById.get(candidateIds[1]).seatClass, "general");
assert.ok(candidateIds.slice(0, 2).every((id) => currentById.get(id).centerId === alternate));
assert.equal((await api(`/admit-cards/verify?token=${encodeURIComponent(oldCards[0].card.qrToken)}`)).status, 404);
assert.equal((await api(`/admit-cards/verify?token=${encodeURIComponent(oldCards[1].card.qrToken)}`)).status, 404);
assert.equal((await api(`/admit-cards/verify?token=${encodeURIComponent(oldCards[2].card.qrToken)}`)).status, 200);
const newCards = await Promise.all(candidateIds.slice(0, 2).map((candidateId) => waitFor(async () => { const value = await statusFor(candidateId, result.run.id); return value?.card ? value : null; })));
assert.ok(newCards.every((item) => item.card.version === 2));
const notificationsResponse = await api(`/allocation/runs/${result.run.id}/notifications`);
const notificationRows = (await notificationsResponse.json()).notifications;
assert.equal(notificationRows.length, 2);
assert.equal(new Set(notificationRows.map((item) => item.dedupeKey)).size, 2);
console.log(JSON.stringify({ status: "passed", parentRunId: initial.runId, replacementRunId: result.run.id, movedCandidateIds: result.movedCandidateIds, preservedCandidateIds: candidateIds.slice(2), notifications: notificationRows.length, replacementCards: newCards.length }));
