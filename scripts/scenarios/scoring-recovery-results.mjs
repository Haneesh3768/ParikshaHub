import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const total = Number(process.env.SCORING_SCENARIO_COUNT ?? 80);
const examCode = `RECOVERY-${Date.now()}`;
const json = (value) => JSON.stringify(value);
const request = async (path, options) => {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return await fetch(`${base}${path}`, options); }
    catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1))); }
  }
  throw lastError;
};
const post = (path, body) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: json(body) });
const get = (path) => request(path);
const waitFor = async (fn, timeoutMs = 60000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 150)); }
  throw new Error("timed out waiting for scoring worker");
};
const parallel = async (count, concurrency, task) => {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(count, concurrency) }, async () => { while (true) { const index = next++; if (index >= count) return; await task(index); } }));
};
const compose = (...args) => execFileSync("docker", ["compose", ...args], { stdio: "ignore" });
let workersStopped = false;
try {
  const keyResponse = await post(`/scoring/exams/${examCode}/answer-keys`, { key: Object.fromEntries(["q1", "q2", "q3", "q4"].map((q) => [q, { answer: "A", marks: 1 }])), normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "final key for recovery and publication scenario" });
  assert.equal(keyResponse.status, 201);
  const key = (await keyResponse.json()).answerKey;
  console.log(`seeded key for ${examCode}`);
  const submissions = [];
  for (let start = 0; start < total; start += 40) {
    await parallel(Math.min(40, total - start), 20, async (offset) => {
      const index = start + offset;
      const correctCount = index % 5;
      const answers = Object.fromEntries(["q1", "q2", "q3", "q4"].map((question, n) => [question, n < correctCount ? "A" : "X"]));
      const response = await post(`/scoring/exams/${examCode}/submissions`, { candidateId: `${examCode}-candidate-${index}`, shiftId: `shift-${index % 3 + 1}`, dateOfBirth: `1990-${String(index % 12 + 1).padStart(2, "0")}-01`, answers });
      assert.equal(response.status, 201);
      submissions[index] = (await response.json()).submission;
    });
  }
  console.log(`seeded ${submissions.length} submissions`);

  compose("stop", "scoring-worker-2");
  const queued = await post(`/scoring/exams/${examCode}/recalculation-jobs`, { answerKeyVersionId: key.id });
  assert.equal(queued.status, 202);
  const enqueue = await queued.json();
  assert.equal(enqueue.enqueued, total);
  console.log(`enqueued ${total} score jobs`);
  await waitFor(async () => { const response = await get(`/scoring/exams/${examCode}/recalculation-jobs?answerKeyVersionId=${key.id}`); const status = await response.json(); return (status.counts?.processing ?? 0) > 0 ? status : null; });
  compose("kill", "-s", "SIGKILL", "scoring-worker-1");
  compose("up", "-d", "scoring-worker-2");
  const finished = await waitFor(async () => { const response = await get(`/scoring/exams/${examCode}/recalculation-jobs?answerKeyVersionId=${key.id}`); const status = await response.json(); return status.counts?.complete === total ? status : null; }, 90000);
  assert.ok(finished.attempts > total, "the killed worker's leased job must be retried");
  console.log(`completed scoring with ${finished.attempts} attempts`);

  await parallel(total, 20, async (index) => {
    const history = await get(`/scoring/submissions/${submissions[index].id}/revisions`);
    assert.equal(history.status, 200);
    const rows = (await history.json()).revisions;
    assert.equal(rows.filter((row) => row.revision.answerKeyVersionId === key.id).length, 1);
  });
  compose("stop", "scoring-worker-1", "scoring-worker-2");
  workersStopped = true;
  console.log("stopped both scoring workers");

  const beforePublication = await get(`/results/${examCode}/candidates/${encodeURIComponent(submissions[0].candidateId)}`);
  assert.equal(beforePublication.status, 404);
  const announcedAt = new Date(Date.now() + 3000).toISOString();
  const publicationResponse = await post(`/results/${examCode}/publications`, { announcedAt, reason: "all submissions scored against final key" });
  if (publicationResponse.status !== 201) throw new Error(`publication failed: ${await publicationResponse.text()}`);
  const publication = (await publicationResponse.json()).publication;
  console.log(`scheduled result revision ${publication.revision}`);
  assert.equal((await get(`/results/${examCode}/candidates/${encodeURIComponent(submissions[0].candidateId)}`)).status, 404);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(announcedAt) - Date.now() + 100)));
  const candidateResult = await get(`/results/${examCode}/candidates/${encodeURIComponent(submissions[0].candidateId)}`);
  assert.equal(candidateResult.status, 200);
  const visible = await candidateResult.json();
  assert.equal(visible.publication.revision, 1);
  const merit = await get(`/results/${examCode}?limit=100`);
  assert.equal(merit.status, 200);
  const resultRows = (await merit.json()).results;
  assert.equal(resultRows.length, total);
  assert.deepEqual(resultRows.map((row) => row.rank), Array.from({ length: total }, (_, index) => index + 1));
  assert.ok(resultRows.some((row) => row.normalizedScoreBasisPoints !== row.rawScore * 100));
  const idempotentPublish = await post(`/results/${examCode}/publications`, { announcedAt, reason: "all submissions scored against final key" });
  assert.equal(idempotentPublish.status, 200);
  assert.equal((await idempotentPublish.json()).publication.id, publication.id);
  console.log(json({ status: "passed", examCode, candidateId: submissions[0].candidateId, submissions: total, scoringAttempts: finished.attempts, singleRevisionPerSubmission: true, publishedRevision: publication.revision, readModelRows: resultRows.length, scoringWorkersStoppedDuringLookups: true }));
} finally {
  if (workersStopped) compose("up", "-d", "scoring-worker-1", "scoring-worker-2");
  else compose("up", "-d", "scoring-worker-1", "scoring-worker-2");
}

