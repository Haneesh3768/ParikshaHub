import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const api = (path, init) => fetch(`${base}${path}`, init);
const currentResponse = await api("/allocation/current"); assert.equal(currentResponse.status, 200); const current = await currentResponse.json();
const enqueue = await api("/admit-cards/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: current.run.id }) }); assert.equal(enqueue.status, 202, await enqueue.text());
const deadline = Date.now() + 15000; let workerClaimed = false;
while (Date.now() < deadline && !workerClaimed) {
  try { workerClaimed = execFileSync("docker", ["compose", "logs", "--since", "1m", "admit-card-worker-1"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes("claimed "); } catch { /* container may not have emitted logs yet */ }
  if (!workerClaimed) await new Promise((resolve) => setTimeout(resolve, 250));
}
assert.equal(workerClaimed, true, "worker 1 did not claim a durable job");
execFileSync("docker", ["compose", "stop", "--timeout", "2", "admit-card-worker-1"], { stdio: "inherit" });
execFileSync("docker", ["compose", "start", "admit-card-worker-1"], { stdio: "inherit" });
const completionDeadline = Date.now() + 60000; let snapshot;
while (Date.now() < completionDeadline) {
  const response = await api(`/admit-cards/jobs?runId=${encodeURIComponent(current.run.id)}`); snapshot = await response.json();
  if (snapshot.jobs.length === current.assignments.length && snapshot.jobs.every((job) => job.status === "complete") && snapshot.cards.length === current.assignments.length) break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}
assert.equal(snapshot.jobs.length, current.assignments.length); assert.ok(snapshot.jobs.every((job) => job.status === "complete")); assert.equal(snapshot.cards.length, current.assignments.length); assert.ok(snapshot.cards.every((card) => card.active && card.version === 1));
const duplicate = await api("/admit-cards/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: current.run.id }) }); assert.equal(duplicate.status, 202); assert.equal((await duplicate.json()).enqueued, 0);
const firstCandidate = current.assignments[0].candidateId; const cardStatus = await api(`/admit-cards/status/${encodeURIComponent(firstCandidate)}?runId=${encodeURIComponent(current.run.id)}`); assert.equal(cardStatus.status, 200); const status = await cardStatus.json();
const verify = await api(`/admit-cards/verify?token=${encodeURIComponent(status.card.qrToken)}`); assert.equal(verify.status, 200); assert.equal((await verify.json()).valid, true);
console.log(JSON.stringify({ status: "passed", runId: current.run.id, cards: snapshot.cards.length, activeCards: snapshot.cards.filter((card) => card.active).length, duplicateEnqueued: 0, workerRestarted: true, qrVerification: "valid" }));
