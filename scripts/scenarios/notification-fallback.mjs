import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const base = process.env.EXAMINATION_API_URL ?? "http://localhost:3002";
const total = Number(process.env.NOTIFICATION_SCENARIO_COUNT ?? 240);
const examCode = `NOTIFY-${Date.now()}`;
const fetchJson = async (path, method, body) => {
  const response = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method ?? "GET"} ${path}: ${response.status} ${JSON.stringify(data)}`);
  return data;
};
const parallel = async (count, concurrency, task) => {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(count, concurrency) }, async () => { while (true) { const index = next++; if (index >= count) return; await task(index); } }));
};
const waitFor = async (fn, timeoutMs = 60000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 200)); }
  throw new Error("timed out waiting for SMS/WhatsApp delivery jobs");
};

const keyResponse = await fetchJson(`/scoring/exams/${examCode}/answer-keys`, "POST", { key: Object.fromEntries(["q1", "q2", "q3", "q4", "q5"].map((q) => [q, { answer: "A", marks: 1 }])), normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "notification fallback scenario final key" });
const key = keyResponse.answerKey;
const candidates = Array.from({ length: total }, (_, i) => `notify-candidate-${examCode}-${i}`);
await parallel(total, 20, async (i) => {
  const answers = Object.fromEntries(["q1", "q2", "q3", "q4", "q5"].map((q, j) => [q, (i + j) % 2 ? "A" : "B"]));
  const submission = await fetchJson(`/scoring/exams/${examCode}/submissions`, "POST", { candidateId: candidates[i], shiftId: `shift-${i % 3 + 1}`, dateOfBirth: `1990-${String(i % 12 + 1).padStart(2, "0")}-01`, answers });
  const scoreResponse = await fetch(`${base}/scoring/submissions/${submission.submission.id}/recalculate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answerKeyVersionId: key.id }) });
  assert.equal(scoreResponse.status, 201);
});
const announcedAt = new Date(Date.now() + 500).toISOString();
const publication = await fetchJson(`/results/${examCode}/publications`, "POST", { announcedAt, reason: "all notifications reference the final result snapshot" });
assert.equal(publication.publication.revision, 1);
const expectedFallbacks = candidates.filter((candidateId) => {
  const dedupeKey = `result:${examCode}:r1:c${candidateId}:sms`;
  return createHash("sha256").update(dedupeKey).digest().readUInt16BE(0) % 50 === 0;
}).length;
const delivered = await waitFor(async () => {
  const status = await fetchJson(`/notifications/exams/${examCode}/status`, "GET");
  return status.candidatesWithDelivery === total && (status.counts["sms:undelivered"] ?? 0) === expectedFallbacks && (status.counts["whatsapp:delivered"] ?? 0) === expectedFallbacks ? status : null;
});
assert.equal(delivered.candidateCount, total);
assert.equal(delivered.counts["sms:delivered"], total - expectedFallbacks);
assert.equal(delivered.totalJobs, total + expectedFallbacks);
assert.equal(delivered.duplicateChannelKeys, 0);
assert.ok(delivered.smsCurrentWindowCount <= delivered.smsPerSecondLimit);
const repeat = await fetchJson(`/notifications/exams/${examCode}/status`, "GET");
assert.equal(repeat.totalJobs, delivered.totalJobs);
assert.equal(repeat.candidatesWithDelivery, total);
console.log(JSON.stringify({ status: "passed", examCode, candidates: total, smsDelivered: delivered.counts["sms:delivered"], silentSmsDrops: expectedFallbacks, whatsappFallbacks: delivered.counts["whatsapp:delivered"], duplicateChannelKeys: delivered.duplicateChannelKeys, smsLimitPerSecond: delivered.smsPerSecondLimit }));
