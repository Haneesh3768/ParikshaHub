import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const seed = Number(process.env.SCENARIO_SEED ?? 20261206) >>> 0;
const runTag = `${seed}-${Date.now()}`;
let state = seed;
const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
const integer = (min, max) => min + Math.floor(random() * (max - min + 1));
const shuffle = (items) => { const copy = [...items]; for (let i = copy.length - 1; i > 0; i--) { const j = integer(0, i); [copy[i], copy[j]] = [copy[j], copy[i]]; } return copy; };
const postJson = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const json = async (response, expected, label) => { const body = await response.json(); assert.equal(response.status, expected, `${label}: ${JSON.stringify(body)}`); return body; };

// Exercise deterministic allocation, capacity pools, accessibility, and snapshot replay.
let allocationRounds = 0;
for (let round = 0; round < 12; round++) {
  const centerIds = Array.from({ length: 3 }, (_, i) => `rand-${seed}-${round}-c${i}`);
  const count = integer(12, 30);
  const applicants = Array.from({ length: count }, (_, i) => {
    const needsGroundFloor = random() < 0.25;
    const requiresScribe = random() < 0.2;
    return {
      candidateId: `rand-${seed}-${round}-a${i}`,
      applicationTime: new Date(Date.UTC(2026, 0, 1) + integer(0, 100000000)).toISOString(),
      preferences: shuffle(centerIds), shiftId: `shift-${integer(1, 3)}`,
      needsGroundFloor, requiresScribe,
    };
  });
  const shifts = [...new Set(applicants.map((a) => a.shiftId))];
  const capacities = centerIds.flatMap((centerId) => shifts.map((shiftId) => ({
    centerId, shiftId, general: count, groundOnly: count, scribeOnly: count, dual: count,
  })));
  const input = { examDate: "2026-12-20", applicants, capacities };
  const first = await json(await postJson("/allocation/runs", input), 201, `allocation round ${round}`);
  assert.equal(first.assignments.length, count);
  assert.equal(new Set(first.assignments.map((a) => a.candidateId)).size, count, "each applicant has exactly one seat");
  const byId = new Map(applicants.map((a) => [a.candidateId, a]));
  const usage = new Map();
  for (const seat of first.assignments) {
    const applicant = byId.get(seat.candidateId);
    assert.ok(applicant, "assignment belongs to an input applicant");
    assert.ok(applicant.preferences.includes(seat.centerId), "assignment respects declared center preferences");
    assert.equal(seat.shiftId, applicant.shiftId, "assignment preserves requested shift");
    if (applicant.needsGroundFloor) assert.ok(["ground", "dual"].includes(seat.seatClass), "ground-floor constraint");
    if (applicant.requiresScribe) assert.ok(["scribe", "dual"].includes(seat.seatClass), "scribe constraint");
    const key = `${seat.centerId}:${seat.shiftId}:${seat.seatClass}`;
    usage.set(key, (usage.get(key) ?? 0) + 1);
  }
  for (const used of usage.values()) assert.ok(used <= count, "seat-class capacity respected");
  const replay = await json(await postJson("/allocation/runs", { ...input, applicants: [...applicants].reverse() }), 201, `allocation replay ${round}`);
  assert.equal(replay.runId, first.runId);
  assert.equal(replay.inputHash, first.inputHash);
  assert.equal(replay.reused, true);
  allocationRounds++;
}

// Scan randomized chunks, test resumable/replayed writes, then bind each scored sheet to its immutable object.
const current = await json(await fetch(`${base}/allocation/current`), 200, "current allocation");
const keyExam = `RANDOM-${runTag}`;
const answerKey = { Q1: { answer: "A", marks: 2 }, Q2: { answer: "B", marks: 2 }, Q3: { answer: "C", marks: 1 } };
const keyResult = await json(await postJson(`/scoring/exams/${keyExam}/answer-keys`, {
  key: answerKey, normalizationVersion: "choice-v1", scorerVersion: `random-${seed}`, changeReason: "seeded randomized invariant run",
}), 201, "answer key");
const rounds = integer(8, 12);
let chunksVerified = 0;
let submissionsScored = 0;
const linkedSubmissions = [];
for (let round = 0; round < rounds; round++) {
  const totalChunks = integer(2, 4);
  const created = await json(await postJson("/scans/batches", {
    idempotencyKey: `random-${runTag}-${round}`, runId: current.run.id, totalChunks,
  }), 201, `scan batch ${round}`);
  const batchId = created.batch.id;
  const sameBatch = await json(await postJson("/scans/batches", {
    idempotencyKey: `random-${runTag}-${round}`, runId: current.run.id, totalChunks,
  }), 200, `scan batch replay ${round}`);
  assert.equal(sameBatch.batch.id, batchId);
  const buffers = Array.from({ length: totalChunks }, (_, i) => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, seed & 255, round, i, integer(0, 255)]));
  const upload = async (index, bytes, expected, label) => {
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const response = await fetch(`${base}/scans/batches/${batchId}/chunks/${index}`, {
      method: "PUT", headers: { "content-type": "application/octet-stream", "x-image-content-type": "image/png", "x-chunk-sha256": checksum }, body: bytes,
    });
    assert.equal(response.status, expected, `${label} ${round}/${index}`);
  };
  for (const index of shuffle(Array.from({ length: totalChunks }, (_, i) => i))) {
    await upload(index, buffers[index], 201, "initial chunk");
  }
  const retriesAndConflicts = [];
  for (let i = 0; i < totalChunks; i++) {
    if (random() < 0.6) retriesAndConflicts.push({ index: i, bytes: buffers[i], expected: 200, label: "same-chunk retry" });
    if (random() < 0.45) retriesAndConflicts.push({ index: i, bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, seed & 255, round, i, (buffers[i][11] + 1) & 255]), expected: 409, label: "conflicting chunk" });
  }
  for (const action of shuffle(retriesAndConflicts)) {
    await upload(action.index, action.bytes, action.expected, action.label);
  }
  let scan;
  const deadline = Date.now() + 20000;
  do {
    scan = await json(await fetch(`${base}/scans/batches/${batchId}`), 200, `scan status ${round}`);
    if (scan.chunks.length === totalChunks && scan.chunks.every((chunk) => chunk.verifiedAt)) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  assert.equal(scan.chunks.length, totalChunks);
  assert.ok(scan.chunks.every((chunk) => chunk.verifiedAt), `scan worker verifies batch ${round}`);
  const completed = await json(await postJson(`/scans/batches/${batchId}/complete`, {}), 200, `complete ${round}`);
  const replayed = await json(await postJson(`/scans/batches/${batchId}/complete`, {}), 200, `complete replay ${round}`);
  assert.equal(replayed.manifestChecksum, completed.manifestChecksum);
  assert.equal(replayed.replayed, true);

  for (const chunk of scan.chunks) {
    const candidateId = `random-${runTag}-${round}-${chunk.chunkIndex}`;
    const answers = { Q1: random() < 0.5 ? "A" : "Z", Q2: random() < 0.5 ? "B" : "Y", Q3: random() < 0.5 ? "C" : "X" };
    const submission = await json(await postJson(`/scoring/exams/${keyExam}/submissions`, { candidateId, answers, sourceChunkId: chunk.id }), 201, `submission ${candidateId}`);
    const replaySubmission = await json(await postJson(`/scoring/exams/${keyExam}/submissions`, { candidateId, answers, sourceChunkId: chunk.id }), 200, `submission replay ${candidateId}`);
    assert.equal(replaySubmission.submission.id, submission.submission.id);
    linkedSubmissions.push({ id: submission.submission.id, candidateId, chunk });
    chunksVerified++;
  }
}

const enqueued = await json(await postJson(`/scoring/exams/${keyExam}/recalculation-jobs`, {}), 202, "enqueue randomized scoring");
assert.equal(enqueued.enqueued, linkedSubmissions.length);
const replayedJobs = await json(await postJson(`/scoring/exams/${keyExam}/recalculation-jobs`, {}), 202, "replay scoring enqueue");
assert.equal(replayedJobs.enqueued, 0);
assert.equal(replayedJobs.reused, linkedSubmissions.length);
let jobState;
const scoringDeadline = Date.now() + 30000;
do {
  jobState = await json(await fetch(`${base}/scoring/exams/${keyExam}/recalculation-jobs`), 200, "randomized scoring job status");
  if ((jobState.counts.complete ?? 0) === linkedSubmissions.length) break;
  assert.equal(jobState.counts.failed ?? 0, 0, "no randomized score job failed");
  await new Promise((resolve) => setTimeout(resolve, 250));
} while (Date.now() < scoringDeadline);
assert.equal(jobState.counts.complete, linkedSubmissions.length, "scoring workers complete every linked submission");
for (const linked of linkedSubmissions) {
  const history = await json(await fetch(`${base}/scoring/submissions/${linked.id}/revisions`), 200, `revision history ${linked.candidateId}`);
  assert.equal(history.revisions.length, 1, "one score revision for submission/key/scorer");
  const provenance = history.revisions[0].revision.provenance;
  assert.equal(provenance.sourceChunkId, linked.chunk.id);
  assert.equal(provenance.sourceChunkChecksum, linked.chunk.checksum);
  assert.equal(provenance.sourceImageObjectKey, linked.chunk.objectKey);
  submissionsScored++;
}

console.log(JSON.stringify({ status: "passed", seed, runTag, allocationRounds, randomizedScanBatches: rounds, chunksVerified, submissionsScored, invariantGroups: ["assignment uniqueness", "capacity and accessibility", "preference/shift consistency", "snapshot replay", "randomized chunk retries/conflicts", "verified manifest replay", "scan-object-to-score provenance", "score revision idempotency"], answerKeyVersionId: keyResult.answerKey.id }));
