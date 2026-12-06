import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const lookupRequests = Number(process.env.LOOKUP_REQUESTS ?? 5000);
const concurrency = Number(process.env.LOOKUP_CONCURRENCY ?? 100);
const candidateCount = Number(process.env.LOAD_SEED_CANDIDATES ?? 80);
for (const [name, value, min, max] of [
  ["LOOKUP_REQUESTS", lookupRequests, 1, 1000000],
  ["LOOKUP_CONCURRENCY", concurrency, 1, 1000],
  ["LOAD_SEED_CANDIDATES", candidateCount, 10, 1000],
]) assert.ok(Number.isInteger(value) && value >= min && value <= max, `${name} must be an integer from ${min} to ${max}`);

const runTag = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const examCode = `LOAD-${runTag}`;
const postJson = async (path, body, expected, label) => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const value = await response.json();
  assert.equal(response.status, expected, `${label}: ${JSON.stringify(value)}`);
  return value;
};

const key = await postJson(`/scoring/exams/${examCode}/answer-keys`, {
  key: { q1: { answer: "A", marks: 1 }, q2: { answer: "B", marks: 1 } },
  normalizationVersion: "choice-v1", scorerVersion: "capacity-smoke-v1", changeReason: "seed read-model capacity fixture",
}, 201, "create benchmark answer key");
const candidates = [];
for (let i = 0; i < candidateCount; i++) {
  const candidateId = `load-${runTag}-${i}`;
  const submission = await postJson(`/scoring/exams/${examCode}/submissions`, { candidateId, shiftId: `shift-${i % 3}`, answers: { q1: "A", q2: i % 2 ? "B" : "X" } }, 201, `create ${candidateId}`);
  const scored = await postJson(`/scoring/submissions/${submission.submission.id}/recalculate`, { answerKeyVersionId: key.answerKey.id }, 201, `score ${candidateId}`);
  assert.equal(scored.revision.submissionId, submission.submission.id);
  candidates.push(candidateId);
}
await postJson(`/results/${examCode}/publications`, {
  announcedAt: new Date(Date.now() - 1000).toISOString(), reason: "capacity smoke fixture",
}, 201, "publish benchmark results");

let next = 0;
let failures = 0;
const latencies = [];
const started = performance.now();
await Promise.all(Array.from({ length: Math.min(concurrency, lookupRequests) }, async () => {
  while (true) {
    const index = next++;
    if (index >= lookupRequests) return;
    const candidateId = candidates[index % candidates.length];
    const requestStarted = performance.now();
    try {
      const response = await fetch(`${base}/results/${examCode}/candidates/${candidateId}`);
      const duration = performance.now() - requestStarted;
      latencies.push(duration);
      if (response.status !== 200) { failures++; await response.arrayBuffer(); continue; }
      const body = await response.json();
      if (body.result.candidateId !== candidateId) failures++;
    } catch { failures++; latencies.push(performance.now() - requestStarted); }
  }
}));
const elapsedSeconds = (performance.now() - started) / 1000;
latencies.sort((a, b) => a - b);
const percentile = (p) => latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * p) - 1)] ?? 0;
const lookupsPerSecond = lookupRequests / elapsedSeconds;
assert.equal(failures, 0, `${failures} lookup failures`);
console.log(JSON.stringify({
  status: "passed", examCode, seededCandidates: candidateCount, lookupRequests, concurrency,
  elapsedSeconds: Number(elapsedSeconds.toFixed(2)), lookupsPerSecond: Number(lookupsPerSecond.toFixed(1)),
  latencyMs: { p50: Number(percentile(0.5).toFixed(1)), p95: Number(percentile(0.95).toFixed(1)), p99: Number(percentile(0.99).toFixed(1)), max: Number((latencies.at(-1) ?? 0).toFixed(1)) },
  failures, assessmentTargetPerSecond: 556,
  targetRatio: Number((lookupsPerSecond / 556).toFixed(3)),
  note: "Local bounded smoke run; not proof of assessment-scale throughput or multi-instance capacity.",
}));
