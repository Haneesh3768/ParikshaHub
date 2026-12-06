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
const candidateIds = [`photo-target-${suffix}`, `photo-control-${suffix}`];
const allocationResponse = await api("/allocation/runs", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    examDate: "2026-12-20",
    capacities: [{ centerId: `photo-center-${suffix}`, shiftId: "am", general: 2, groundOnly: 0, scribeOnly: 0, dual: 0 }],
    applicants: candidateIds.map((candidateId, index) => ({ candidateId, applicationTime: new Date(Date.UTC(2026, 0, index + 1)).toISOString(), preferences: [`photo-center-${suffix}`, `photo-backup-a-${suffix}`, `photo-backup-b-${suffix}`], shiftId: "am", needsGroundFloor: false, requiresScribe: false })),
  }),
});
if (allocationResponse.status !== 201) throw new Error(`allocation failed: ${await allocationResponse.text()}`);
const allocation = await allocationResponse.json();
const enqueueResponse = await api("/admit-cards/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: allocation.runId }) });
if (enqueueResponse.status !== 202) throw new Error(`enqueue failed: ${await enqueueResponse.text()}`);

const statusFor = async (candidateId) => {
  const response = await api(`/admit-cards/status/${encodeURIComponent(candidateId)}?runId=${allocation.runId}`);
  return response.status === 200 ? response.json() : null;
};
const initial = await Promise.all(candidateIds.map((id) => waitFor(async () => { const value = await statusFor(id); return value?.card ? value : null; })));
assert.ok(initial.every((item) => item.card.version === 1));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
const photoResponse = await api(`/admit-cards/photo/${encodeURIComponent(candidateIds[0])}`, { method: "PUT", headers: { "content-type": "image/png" }, body: png });
if (photoResponse.status !== 202) throw new Error(`photo update failed: ${await photoResponse.text()}`);
const photo = await photoResponse.json();
assert.equal(photo.priority, 100);
const updated = await waitFor(async () => { const value = await statusFor(candidateIds[0]); return value?.card?.version === 2 ? value : null; });
const unchanged = await statusFor(candidateIds[1]);
assert.equal(updated.card.photoVersion, 1);
assert.equal(unchanged.card.version, 1);
assert.equal(unchanged.card.photoVersion, 0);
assert.equal((await api(`/admit-cards/verify?token=${encodeURIComponent(initial[0].card.qrToken)}`)).status, 404);
assert.equal((await api(`/admit-cards/verify?token=${encodeURIComponent(initial[1].card.qrToken)}`)).status, 200);
console.log(JSON.stringify({ status: "passed", runId: allocation.runId, candidateIds, changedCardVersion: updated.card.version, photoVersion: updated.card.photoVersion, unchangedControlVersion: unchanged.card.version }));
