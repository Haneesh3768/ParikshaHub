import { createHash } from "node:crypto";
import express from "express";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { allocationRuns, admitCardJobs, admitCards, answerKeyVersions, candidateSubmissions, manualReviewItems, scanBatches, scanChunks, scanOutboxEvents, scoreRevisions, seatAllocations } from "./db/schema.js";
import { allocateSeats, type AllocationInput } from "./allocation/allocation-domain.js";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { scoreSubmission, sha256, type AnswerKey, type SubmissionAnswers } from "./scoring/scoring-domain.js";
import { startScanOutboxRelay } from "./events/scan-outbox-relay.js";

const app = express(); app.use(express.json({ limit: "2mb" }));
const port = Number(process.env.PORT ?? 3002);
app.get("/healthz", async (_req, res) => { try { await pool.query("select 1"); res.json({ status: "ok", service: "examination-api" }); } catch { res.status(503).json({ status: "unavailable" }); } });
app.post("/allocation/runs", async (req, res) => {
  try {
    const input = req.body as AllocationInput;
    const result = allocateSeats(input);
    if (result.unassigned.length) return res.status(409).json({ error: "capacity_or_accessibility_shortfall", unassigned: result.unassigned, inputHash: result.inputHash });
    const normalized = { examDate: input.examDate, applicants: [...input.applicants].sort((a,b)=>a.candidateId.localeCompare(b.candidateId)), capacities: [...input.capacities].sort((a,b)=>a.centerId.localeCompare(b.centerId)||a.shiftId.localeCompare(b.shiftId)) };
    let reused = false;
    const run = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(71032)`);
      await tx.update(allocationRuns).set({ isCurrent: false });
      const existing = await tx.select().from(allocationRuns).where(eq(allocationRuns.inputHash, result.inputHash)).limit(1);
      if (existing[0]) { reused = true; await tx.update(allocationRuns).set({ isCurrent: true }).where(eq(allocationRuns.id, existing[0].id)); return existing[0]; }
      const [created] = await tx.insert(allocationRuns).values({ examDate: input.examDate, inputHash: result.inputHash, inputSnapshot: normalized, status: "complete", isCurrent: true }).returning();
      if (!created) throw new Error("allocation run insert failed");
      for (const assignment of result.assignments) await tx.insert(seatAllocations).values({ runId: created.id, ...assignment });
      return created;
    });
    res.status(201).json({ runId: run.id, inputHash: run.inputHash, status: run.status, assignments: result.assignments, reused });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "invalid allocation input" }); }
});
app.get("/allocation/current", async (_req, res) => { const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.isCurrent, true)).limit(1); if (!run) return res.status(404).json({ error: "no_current_run" }); const assignments = await db.select().from(seatAllocations).where(eq(seatAllocations.runId, run.id)).orderBy(asc(seatAllocations.candidateId)); res.json({ run, assignments }); });
app.get("/allocation/runs/:runId", async (req, res) => { const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, req.params.runId)).limit(1); if (!run) return res.status(404).json({ error: "run_not_found" }); const limit = Math.max(1, Math.min(500, Number(req.query.limit ?? 100))); const offset = Math.max(0, Number(req.query.offset ?? 0)); const assignments = await db.select().from(seatAllocations).where(eq(seatAllocations.runId, run.id)).orderBy(asc(seatAllocations.candidateId)).limit(limit).offset(offset); res.json({ run, assignments, limit, offset }); });
app.post("/admit-cards/jobs", async (req, res) => {
  const runId = req.body?.runId;
  if (typeof runId !== "string") return res.status(400).json({ error: "runId_required" });
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, runId)).limit(1);
  if (!run || run.status !== "complete") return res.status(404).json({ error: "completed_allocation_run_not_found" });
  const assignments = await db.select().from(seatAllocations).where(eq(seatAllocations.runId, run.id));
  if (!assignments.length) return res.status(409).json({ error: "allocation_has_no_assignments" });
  const inserted = await db.insert(admitCardJobs).values(assignments.map((a) => ({ runId: run.id, candidateId: a.candidateId, status: "pending" }))).onConflictDoNothing().returning({ id: admitCardJobs.id });
  const jobs = await db.select({ id: admitCardJobs.id, candidateId: admitCardJobs.candidateId, status: admitCardJobs.status, attempts: admitCardJobs.attempts, lastError: admitCardJobs.lastError }).from(admitCardJobs).where(eq(admitCardJobs.runId, run.id)).orderBy(asc(admitCardJobs.candidateId));
  res.status(202).json({ runId: run.id, enqueued: inserted.length, jobs });
});
app.get("/admit-cards/jobs", async (req, res) => {
  const runId = String(req.query.runId ?? "");
  if (!runId) return res.status(400).json({ error: "runId_required" });
  const jobs = await db.select({ id: admitCardJobs.id, candidateId: admitCardJobs.candidateId, status: admitCardJobs.status, attempts: admitCardJobs.attempts, lastError: admitCardJobs.lastError }).from(admitCardJobs).where(eq(admitCardJobs.runId, runId)).orderBy(asc(admitCardJobs.candidateId));
  const cards = await db.select({ candidateId: admitCards.candidateId, version: admitCards.version, objectKey: admitCards.objectKey, active: admitCards.active }).from(admitCards).where(eq(admitCards.runId, runId));
  res.json({ runId, jobs, cards });
});
app.get("/admit-cards/status/:candidateId", async (req, res) => {
  const runId = String(req.query.runId ?? ""); if (!runId) return res.status(400).json({ error: "runId_required" });
  const [job] = await db.select().from(admitCardJobs).where(and(eq(admitCardJobs.runId, runId), eq(admitCardJobs.candidateId, req.params.candidateId))).limit(1);
  if (!job) return res.status(404).json({ error: "admit_card_job_not_found" });
  const [card] = await db.select().from(admitCards).where(and(eq(admitCards.runId, runId), eq(admitCards.candidateId, req.params.candidateId), eq(admitCards.active, true))).limit(1);
  res.json({ job, card: card ?? null });
});
app.get("/admit-cards/verify", async (req, res) => {
  const token = String(req.query.token ?? ""); if (!token) return res.status(400).json({ valid: false, error: "token_required" });
  const [card] = await db.select({ candidateId: admitCards.candidateId, runId: admitCards.runId, version: admitCards.version, active: admitCards.active }).from(admitCards).where(eq(admitCards.qrToken, token)).limit(1);
  if (!card || !card.active) return res.status(404).json({ valid: false });
  res.json({ valid: true, candidateId: card.candidateId, runId: card.runId, version: card.version });
});
const scanS3 = new S3Client({ region: "us-east-1", endpoint: process.env.S3_ENDPOINT ?? "http://localhost:8333", forcePathStyle: true, credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "admin", secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "admin" } });
const scanBucket = process.env.S3_BUCKET ?? "parikshahub-documents";
const isValidImage = (bytes: Buffer, contentType: string) => contentType === "image/jpeg" ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff : contentType === "image/png" ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : false;
app.post("/scans/batches", async (req, res) => {
  const { idempotencyKey, runId, totalChunks } = req.body ?? {};
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || typeof runId !== "string" || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 10000) return res.status(400).json({ error: "idempotencyKey_runId_and_valid_totalChunks_required" });
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, runId)).limit(1); if (!run || run.status !== "complete") return res.status(404).json({ error: "completed_allocation_run_not_found" });
  try {
    const [batch] = await db.insert(scanBatches).values({ idempotencyKey, runId, totalChunks, status: "receiving" }).onConflictDoNothing().returning();
    if (batch) return res.status(201).json({ batch, reused: false });
    const [existing] = await db.select().from(scanBatches).where(eq(scanBatches.idempotencyKey, idempotencyKey)).limit(1);
    if (!existing) throw new Error("idempotent scan batch not found");
    if (existing.runId !== runId || existing.totalChunks !== totalChunks) return res.status(409).json({ error: "idempotency_key_payload_mismatch" });
    res.status(200).json({ batch: existing, reused: true });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "scan_batch_create_failed" }); }
});
app.get("/scans/batches/:batchId", async (req, res) => {
  const [batch] = await db.select().from(scanBatches).where(eq(scanBatches.id, req.params.batchId)).limit(1); if (!batch) return res.status(404).json({ error: "scan_batch_not_found" });
  const chunks = await db.select().from(scanChunks).where(eq(scanChunks.batchId, batch.id)).orderBy(asc(scanChunks.chunkIndex)); res.json({ batch, chunks });
});
app.put("/scans/batches/:batchId/chunks/:chunkIndex", express.raw({ type: "application/octet-stream", limit: "10mb" }), async (req, res) => {
  const batchId = req.params.batchId; const chunkIndex = Number(req.params.chunkIndex); const contentType = String(req.header("x-image-content-type") ?? "");
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !(req.body instanceof Buffer) || req.body.length === 0) return res.status(400).json({ error: "valid_chunk_index_and_binary_body_required" });
  const bytes = req.body as Buffer; const checksum = createHash("sha256").update(bytes).digest("hex"); const providedChecksum = String(req.header("x-chunk-sha256") ?? "");
  if (providedChecksum && providedChecksum !== checksum) return res.status(422).json({ error: "chunk_checksum_mismatch", checksum });
  const [batch] = await db.select().from(scanBatches).where(eq(scanBatches.id, batchId)).limit(1); if (!batch) return res.status(404).json({ error: "scan_batch_not_found" });
  if (chunkIndex >= batch.totalChunks) return res.status(400).json({ error: "chunk_index_out_of_range" });
  const [existing] = await db.select().from(scanChunks).where(and(eq(scanChunks.batchId, batch.id), eq(scanChunks.chunkIndex, chunkIndex))).limit(1);
  if (existing) return existing.checksum === checksum ? res.status(200).json({ chunk: existing, replayed: true, batchStatus: batch.status }) : res.status(409).json({ error: "chunk_already_uploaded_with_different_checksum" });
  if (batch.status !== "receiving") return res.status(409).json({ error: "batch_is_not_receiving", status: batch.status });
  const valid = isValidImage(bytes, contentType); const objectKey = `${valid ? "scan-batches" : "scan-quarantine"}/${batch.id}/chunk-${chunkIndex}-${checksum}`;
  await scanS3.send(new PutObjectCommand({ Bucket: scanBucket, Key: objectKey, Body: bytes, ContentType: contentType || "application/octet-stream" }));
  const chunk = await db.transaction(async (tx) => { const [stored] = await tx.insert(scanChunks).values({ batchId: batch.id, chunkIndex, checksum, objectKey, contentType: contentType || "application/octet-stream", byteLength: bytes.length, validImage: valid }).onConflictDoNothing().returning(); if (stored) await tx.insert(scanOutboxEvents).values({ eventType: "scan.chunk.received", schemaVersion: 1, payload: { batchId: batch.id, chunkIndex, checksum, objectKey } }); return stored; });
  if (!valid) { console.warn(JSON.stringify({ event: "scan_chunk_quarantined", batchId: batch.id, chunkIndex, checksum })); await db.update(scanBatches).set({ status: "quarantined", quarantineReason: "unsupported_or_corrupt_image_header" }).where(eq(scanBatches.id, batch.id)); return res.status(422).json({ error: "corrupt_image_quarantined", chunkId: chunk?.id ?? null }); }
  if (!chunk) { const [stored] = await db.select().from(scanChunks).where(and(eq(scanChunks.batchId, batch.id), eq(scanChunks.chunkIndex, chunkIndex))).limit(1); if (stored?.checksum !== checksum) return res.status(409).json({ error: "chunk_already_uploaded_with_different_checksum" }); return res.status(200).json({ chunk: stored, replayed: true, batchStatus: batch.status }); }
  res.status(201).json({ chunk, replayed: false, batchStatus: batch.status });
});
app.get("/scans/quarantine", async (req, res) => {
  const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 50))); const offset = Math.max(0, Number(req.query.offset ?? 0));
  const batches = await db.select().from(scanBatches).where(eq(scanBatches.status, "quarantined")).orderBy(asc(scanBatches.createdAt)).limit(limit).offset(offset);
  const items = await Promise.all(batches.map(async (batch) => ({ batch, chunks: await db.select().from(scanChunks).where(eq(scanChunks.batchId, batch.id)).orderBy(asc(scanChunks.chunkIndex)) })));
  res.json({ items, limit, offset });
});
app.post("/scans/batches/:batchId/complete", async (req, res) => {
  const [batch] = await db.select().from(scanBatches).where(eq(scanBatches.id, req.params.batchId)).limit(1); if (!batch) return res.status(404).json({ error: "scan_batch_not_found" });
  if (batch.status === "complete") return res.json({ batchId: batch.id, status: "complete", manifestChecksum: batch.manifestChecksum, replayed: true });
  if (batch.status !== "receiving") return res.status(409).json({ error: "batch_is_not_receiving", status: batch.status });
  const chunks = await db.select().from(scanChunks).where(eq(scanChunks.batchId, batch.id)).orderBy(asc(scanChunks.chunkIndex));
  if (chunks.length !== batch.totalChunks || chunks.some((chunk, index) => chunk.chunkIndex !== index || !chunk.validImage)) return res.status(409).json({ error: "incomplete_or_invalid_chunk_manifest", expected: batch.totalChunks, received: chunks.length });
  if (chunks.some((chunk) => !chunk.verifiedAt)) return res.status(409).json({ error: "chunk_validation_pending" });
  const manifestChecksum = createHash("sha256").update(chunks.map((chunk) => `${chunk.chunkIndex}:${chunk.checksum}`).join("\n")).digest("hex");
  const [updated] = await db.update(scanBatches).set({ status: "complete", manifestChecksum, completedAt: new Date() }).where(and(eq(scanBatches.id, batch.id), eq(scanBatches.status, "receiving"))).returning();
  if (!updated) return res.status(409).json({ error: "batch_state_changed" });
  res.json({ batchId: batch.id, status: updated.status, manifestChecksum, replayed: false });
});
app.post("/scoring/exams/:examCode/answer-keys", async (req, res) => {
  const examCode = req.params.examCode; const { key, normalizationVersion, scorerVersion, changeReason } = req.body ?? {};
  if (!key || typeof key !== "object" || Array.isArray(key) || !Object.keys(key).length || typeof changeReason !== "string" || !changeReason.trim()) return res.status(400).json({ error: "answer_key_and_change_reason_required" });
  if (normalizationVersion !== "choice-v1" || typeof scorerVersion !== "string" || !scorerVersion.trim()) return res.status(400).json({ error: "supported_normalization_and_scorer_versions_required" });
  try { for (const [question, rule] of Object.entries(key as Record<string, { answer?: unknown; marks?: unknown; dropped?: unknown }>)) if (!question || typeof rule.answer !== "string" || !Number.isInteger(rule.marks) || Number(rule.marks) < 0 || (rule.dropped !== undefined && typeof rule.dropped !== "boolean")) return res.status(400).json({ error: `invalid_answer_key_rule:${question}` }); } catch { return res.status(400).json({ error: "invalid_answer_key" }); }
  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${examCode}))`);
    const latest = await tx.select().from(answerKeyVersions).where(eq(answerKeyVersions.examCode, examCode)).orderBy(desc(answerKeyVersions.version)).limit(1);
    const version = (latest[0]?.version ?? 0) + 1;
    await tx.update(answerKeyVersions).set({ isCurrent: false }).where(eq(answerKeyVersions.examCode, examCode));
    const [row] = await tx.insert(answerKeyVersions).values({ examCode, version, key: key as AnswerKey, normalizationVersion, scorerVersion, changeReason: changeReason.trim(), isCurrent: true }).returning();
    return row;
  });
  res.status(201).json({ answerKey: created, keyHash: sha256(JSON.stringify(Object.fromEntries(Object.entries(key as Record<string, unknown>).sort(([a],[b])=>a.localeCompare(b)))) ) });
});
app.post("/scoring/exams/:examCode/submissions", async (req, res) => {
  const examCode = req.params.examCode; const { candidateId, answers } = req.body ?? {};
  if (typeof candidateId !== "string" || !candidateId.trim() || !answers || typeof answers !== "object" || Array.isArray(answers)) return res.status(400).json({ error: "candidateId_and_answers_required" });
  const answerSnapshot = Object.fromEntries(Object.entries(answers as Record<string, unknown>).sort(([a],[b])=>a.localeCompare(b)));
  const submissionHash = sha256(JSON.stringify(answerSnapshot));
  const [existing] = await db.select().from(candidateSubmissions).where(and(eq(candidateSubmissions.examCode, examCode), eq(candidateSubmissions.candidateId, candidateId))).limit(1);
  if (existing) return existing.submissionHash === submissionHash ? res.status(200).json({ submission: existing, reused: true }) : res.status(409).json({ error: "submission_is_immutable" });
  const [submission] = await db.insert(candidateSubmissions).values({ examCode, candidateId, answers: answers as SubmissionAnswers, submissionHash }).onConflictDoNothing().returning();
  if (submission) return res.status(201).json({ submission, reused: false });
  const [raced] = await db.select().from(candidateSubmissions).where(and(eq(candidateSubmissions.examCode, examCode), eq(candidateSubmissions.candidateId, candidateId))).limit(1);
  return raced?.submissionHash === submissionHash ? res.status(200).json({ submission: raced, reused: true }) : res.status(409).json({ error: "submission_is_immutable" });
});
app.post("/scoring/submissions/:submissionId/recalculate", async (req, res) => {
  const [submission] = await db.select().from(candidateSubmissions).where(eq(candidateSubmissions.id, req.params.submissionId)).limit(1); if (!submission) return res.status(404).json({ error: "submission_not_found" });
  const [keyVersion] = req.body?.answerKeyVersionId ? await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.id, String(req.body.answerKeyVersionId)), eq(answerKeyVersions.examCode, submission.examCode))).limit(1) : await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.examCode, submission.examCode), eq(answerKeyVersions.isCurrent, true))).limit(1);
  if (!keyVersion) return res.status(409).json({ error: "answer_key_version_not_found" });
  const score = scoreSubmission({ answers: submission.answers, answerKey: keyVersion.key, normalizationVersion: keyVersion.normalizationVersion, scorerVersion: keyVersion.scorerVersion, changeReason: keyVersion.changeReason });
  const result = await db.transaction(async (tx) => {
    const [inserted] = await tx.insert(scoreRevisions).values({ submissionId: submission.id, answerKeyVersionId: keyVersion.id, scorerVersion: keyVersion.scorerVersion, rawScore: score.rawScore, maxScore: score.maxScore, percentageBasisPoints: Math.round(score.percentage * 100), provenance: { ...score.provenance, droppedQuestions: score.droppedQuestions, createdFromSubmissionId: submission.id, answerKeyVersion: keyVersion.version } }).onConflictDoNothing().returning();
    const [revision] = inserted ? [inserted] : await tx.select().from(scoreRevisions).where(and(eq(scoreRevisions.submissionId, submission.id), eq(scoreRevisions.answerKeyVersionId, keyVersion.id), eq(scoreRevisions.scorerVersion, keyVersion.scorerVersion))).limit(1);
    if (inserted && score.reviewReasons.length) await tx.insert(manualReviewItems).values(score.reviewReasons.map((reason) => ({ scoreRevisionId: revision.id, reason, status: "open" }))).onConflictDoNothing();
    return { revision, reused: !inserted };
  });
  res.status(result.reused ? 200 : 201).json({ revision: result.revision, percentage: score.percentage, droppedQuestions: score.droppedQuestions, reviewReasons: score.reviewReasons, reused: result.reused });
});
app.get("/scoring/submissions/:submissionId/revisions", async (req, res) => {
  const revisions = await db.select({ revision: scoreRevisions, keyVersion: answerKeyVersions.version, changeReason: answerKeyVersions.changeReason }).from(scoreRevisions).innerJoin(answerKeyVersions, eq(scoreRevisions.answerKeyVersionId, answerKeyVersions.id)).where(eq(scoreRevisions.submissionId, req.params.submissionId)).orderBy(asc(scoreRevisions.createdAt));
  res.json({ revisions });
});
app.get("/scoring/exams/:examCode/manual-review", async (req, res) => {
  const items = await db.select({ item: manualReviewItems, revisionId: scoreRevisions.id, submissionId: candidateSubmissions.id, candidateId: candidateSubmissions.candidateId, examCode: candidateSubmissions.examCode }).from(manualReviewItems).innerJoin(scoreRevisions, eq(manualReviewItems.scoreRevisionId, scoreRevisions.id)).innerJoin(candidateSubmissions, eq(scoreRevisions.submissionId, candidateSubmissions.id)).where(eq(candidateSubmissions.examCode, req.params.examCode)).orderBy(asc(manualReviewItems.createdAt));
  res.json({ items });
});
startScanOutboxRelay();
app.listen(port, "0.0.0.0", () => console.log(`examination-api listening on port ${port}`));
