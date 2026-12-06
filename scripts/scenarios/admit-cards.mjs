import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const api = (path, init) => fetch(`${base}${path}`, init);
const seed = `worker-restart-${Date.now()}`;
const candidateIds = [0, 1, 2, 3].map((index) => `admit-${seed}-${index}`);
const allocation = await api("/allocation/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ examDate: "2026-12-20", capacities: [{ centerId: "admit-center", shiftId: "am", general: 4, groundOnly: 0, scribeOnly: 0, dual: 0 }], applicants: candidateIds.map((candidateId, index) => ({ candidateId, applicationTime: new Date(Date.UTC(2026, 0, index + 1)).toISOString(), preferences: ["admit-center", "admit-backup-1", "admit-backup-2"], shiftId: "am", needsGroundFloor: false, requiresScribe: false })) }) });
assert.equal(allocation.status, 201); const current = await allocation.json();
execFileSync("docker", ["compose", "stop", "--timeout", "2", "admit-card-worker-2"], { stdio: "inherit" });
const enqueue = await api("/admit-cards/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: current.runId }) }); assert.equal(enqueue.status, 202, await enqueue.text());
const deadline = Date.now() + 15000; let workerClaimed = false;
while (Date.now() < deadline && !workerClaimed) {
  try { const logs = execFileSync("docker", ["compose", "logs", "--since", "1m", "admit-card-worker-1"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); workerClaimed = candidateIds.some((id) => logs.includes(`for ${id}`)); } catch { /* container may not have emitted logs yet */ }
  if (!workerClaimed) await new Promise((resolve) => setTimeout(resolve, 250));
}
if (!workerClaimed) { execFileSync("docker", ["compose", "start", "admit-card-worker-2"], { stdio: "inherit" }); throw new Error("worker 1 did not claim a job from this run"); }
execFileSync("docker", ["compose", "stop", "--timeout", "2", "admit-card-worker-1"], { stdio: "inherit" });
execFileSync("docker", ["compose", "start", "admit-card-worker-2"], { stdio: "inherit" });
execFileSync("docker", ["compose", "start", "admit-card-worker-1"], { stdio: "inherit" });
const completionDeadline = Date.now() + 60000; let snapshot;
while (Date.now() < completionDeadline) {
  const response = await api(`/admit-cards/jobs?runId=${encodeURIComponent(current.runId)}`); snapshot = await response.json();
  if (snapshot.jobs.length === candidateIds.length && snapshot.jobs.every((job) => job.status === "complete") && snapshot.cards.length === candidateIds.length) break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}
assert.equal(snapshot.jobs.length, candidateIds.length); assert.ok(snapshot.jobs.every((job) => job.status === "complete")); assert.equal(snapshot.cards.length, candidateIds.length); assert.ok(snapshot.cards.every((card) => card.active && card.version === 1));
const duplicate = await api("/admit-cards/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: current.runId }) }); assert.equal(duplicate.status, 202); assert.equal((await duplicate.json()).enqueued, 0);
const firstCandidate = candidateIds[0]; const cardStatus = await api(`/admit-cards/status/${encodeURIComponent(firstCandidate)}?runId=${encodeURIComponent(current.runId)}`); assert.equal(cardStatus.status, 200); const status = await cardStatus.json();
const verify = await api(`/admit-cards/verify?token=${encodeURIComponent(status.card.qrToken)}`); assert.equal(verify.status, 200); assert.equal((await verify.json()).valid, true);
console.log(JSON.stringify({ status: "passed", seed, runId: current.runId, cards: snapshot.cards.length, activeCards: snapshot.cards.filter((card) => card.active).length, duplicateEnqueued: 0, workerRestarted: true, qrVerification: "valid" }));
