import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { allocationRuns, admitCardJobs, admitCards, answerKeyVersions, candidateNotifications, candidatePhotos, candidateSubmissions, centerCancellations, manualReviewItems, notificationJobs, notificationRateLimits, resultPublications, resultReadModel, scanBatches, scanChunks, scanOperatorAlerts, scanOutboxEvents, scanQuarantineReviews, scoreJobs, scoreRevisions, seatAllocations } from "./db/schema.js";
import { allocateSeats, type AllocationInput } from "./allocation/allocation-domain.js";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { scoreSubmission, sha256, type AnswerKey, type SubmissionAnswers } from "./scoring/scoring-domain.js";
import { startScanOutboxRelay } from "./events/scan-outbox-relay.js";

const app = express(); app.use(express.json({ limit: "2mb" }));
const port = Number(process.env.PORT ?? 3002);
app.use(express.static(resolve(dirname(fileURLToPath(import.meta.url)), "../public")));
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
app.post("/allocation/runs/:runId/cancel-center", async (req, res) => {
  const centerId = req.body?.centerId;
  if (typeof centerId !== "string" || !centerId.trim()) return res.status(400).json({ error: "centerId_required" });
  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(71032)`);
      const [existingCancellation] = await tx.select().from(centerCancellations).where(and(eq(centerCancellations.parentRunId, req.params.runId), eq(centerCancellations.centerId, centerId))).limit(1);
      if (existingCancellation) {
        const notifications = await tx.select().from(candidateNotifications).where(eq(candidateNotifications.runId, existingCancellation.newRunId)).orderBy(asc(candidateNotifications.candidateId));
        const [run] = await tx.select().from(allocationRuns).where(eq(allocationRuns.id, existingCancellation.newRunId)).limit(1);
        const assignments = await tx.select().from(seatAllocations).where(eq(seatAllocations.runId, existingCancellation.newRunId)).orderBy(asc(seatAllocations.candidateId));
        return { run, assignments, movedCandidateIds: notifications.map((n) => n.candidateId), notifications, reused: true };
      }
      const [parent] = await tx.select().from(allocationRuns).where(and(eq(allocationRuns.id, req.params.runId), eq(allocationRuns.isCurrent, true), eq(allocationRuns.status, "complete"))).limit(1);
      if (!parent) throw new Error("current_completed_allocation_run_not_found");
      const source = parent.inputSnapshot as AllocationInput;
      const existingAssignments = await tx.select().from(seatAllocations).where(eq(seatAllocations.runId, parent.id));
      const moving = existingAssignments.filter((a) => a.centerId === centerId);
      if (!moving.length) throw new Error("center_has_no_assigned_candidates");
      const movingIds = new Set(moving.map((a) => a.candidateId));
      const applicantsById = new Map(source.applicants.map((a) => [a.candidateId, a]));
      const available = source.capacities.map((capacity) => ({ ...capacity, ...(capacity.centerId === centerId ? { general: 0, groundOnly: 0, scribeOnly: 0, dual: 0 } : {}) }));
      const capacityByKey = new Map(available.map((capacity) => [`${capacity.centerId}:${capacity.shiftId}`, capacity]));
      for (const assignment of existingAssignments.filter((a) => !movingIds.has(a.candidateId))) {
        const capacity = capacityByKey.get(`${assignment.centerId}:${assignment.shiftId}`);
        if (!capacity) throw new Error("allocation_snapshot_missing_assignment_capacity");
        const pool = assignment.seatClass === "general" ? "general" : assignment.seatClass === "ground" ? "groundOnly" : assignment.seatClass === "scribe" ? "scribeOnly" : "dual";
        capacity[pool] -= 1;
        if (capacity[pool] < 0) throw new Error("existing_assignments_exceed_snapshot_capacity");
      }
      const movedApplicants = moving.map((assignment) => {
        const applicant = applicantsById.get(assignment.candidateId);
        if (!applicant) throw new Error("allocation_snapshot_missing_candidate");
        const preferences = applicant.preferences.filter((choice) => choice !== centerId);
        let filler = 1;
        while (preferences.length < 3) preferences.push(`__closed_center_${filler++}_${applicant.candidateId}`);
        return { ...applicant, preferences };
      });
      const relocated = allocateSeats({ examDate: source.examDate, applicants: movedApplicants, capacities: available });
      if (relocated.unassigned.length) throw new Error(`relocation_capacity_or_accessibility_shortfall:${relocated.unassigned.join(",")}`);
      const byCandidate = new Map(relocated.assignments.map((assignment) => [assignment.candidateId, assignment]));
      const completeAssignments = existingAssignments.filter((a) => !movingIds.has(a.candidateId)).map((a) => ({ candidateId: a.candidateId, centerId: a.centerId, shiftId: a.shiftId, preferenceRank: a.preferenceRank, seatClass: a.seatClass as "general" | "ground" | "scribe" | "dual" })).concat(relocated.assignments);
      const snapshot = { ...source, cancelledCenterId: centerId, parentRunId: parent.id, changeReason: "center_cancelled", assignments: completeAssignments };
      const inputHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      await tx.update(allocationRuns).set({ isCurrent: false }).where(eq(allocationRuns.isCurrent, true));
      const [run] = await tx.insert(allocationRuns).values({ parentRunId: parent.id, changeReason: "center_cancelled", examDate: parent.examDate, inputHash, inputSnapshot: snapshot, status: "complete", isCurrent: true }).returning();
      if (!run) throw new Error("replacement_allocation_run_insert_failed");
      for (const assignment of completeAssignments) await tx.insert(seatAllocations).values({ runId: run.id, ...assignment });
      for (const candidateId of movingIds) await tx.update(admitCards).set({ active: false }).where(eq(admitCards.candidateId, candidateId));
      await tx.insert(admitCardJobs).values(relocated.assignments.map((a) => ({ runId: run.id, candidateId: a.candidateId, priority: 100, status: "pending" })));
      const noticeValues = relocated.assignments.map((a) => ({ runId: run.id, candidateId: a.candidateId, eventType: "exam.center_relocated", dedupeKey: `${run.id}:center-relocated:${a.candidateId}`, payload: { oldCenterId: centerId, newCenterId: a.centerId, shiftId: a.shiftId, allocationRunId: run.id }, status: "pending" }));
      const notifications = noticeValues.length ? await tx.insert(candidateNotifications).values(noticeValues).returning() : [];
      await tx.insert(centerCancellations).values({ parentRunId: parent.id, newRunId: run.id, centerId });
      return { run, assignments: completeAssignments, movedCandidateIds: relocated.assignments.map((a) => a.candidateId), notifications, reused: false };
    });
    res.status(result.reused ? 200 : 201).json(result);
  } catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : "center_cancellation_failed" }); }
});
app.get("/allocation/runs/:runId/notifications", async (req, res) => {
  const notifications = await db.select().from(candidateNotifications).where(eq(candidateNotifications.runId, req.params.runId)).orderBy(asc(candidateNotifications.candidateId));
  res.json({ notifications });
});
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
app.put("/admit-cards/photo/:candidateId", express.raw({ type: ["image/jpeg", "image/png"], limit: "5mb" }), async (req, res) => {
  const candidateId = req.params.candidateId;
  if (!candidateId || !(req.body instanceof Buffer) || !isValidImage(req.body, String(req.header("content-type") ?? ""))) return res.status(400).json({ error: "valid_jpeg_or_png_photo_required" });
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.isCurrent, true)).limit(1);
  if (!run) return res.status(409).json({ error: "no_current_allocation" });
  const [assignment] = await db.select().from(seatAllocations).where(and(eq(seatAllocations.runId, run.id), eq(seatAllocations.candidateId, candidateId))).limit(1);
  if (!assignment) return res.status(404).json({ error: "candidate_not_assigned_in_current_run" });
  const photoBytes = req.body as Buffer;
  const contentType = String(req.header("content-type"));
  const checksum = createHash("sha256").update(photoBytes).digest("hex");
  const [existingPhoto] = await db.select().from(candidatePhotos).where(eq(candidatePhotos.candidateId, candidateId)).limit(1);
  if (existingPhoto?.checksum === checksum) return res.status(200).json({ candidateId, photoVersion: existingPhoto.version, unchanged: true });
  const version = (existingPhoto?.version ?? 0) + 1;
  const extension = contentType === "image/jpeg" ? "jpg" : "png";
  const objectKey = `candidate-photos/${candidateId}/v${version}.${extension}`;
  await scanS3.send(new PutObjectCommand({ Bucket: scanBucket, Key: objectKey, Body: photoBytes, ContentType: contentType }));
  const [job] = await db.transaction(async (tx) => {
    await tx.insert(candidatePhotos).values({ candidateId, objectKey, checksum, version }).onConflictDoUpdate({ target: candidatePhotos.candidateId, set: { objectKey, checksum, version, updatedAt: new Date() } });
    return tx.insert(admitCardJobs).values({ runId: run.id, candidateId, priority: 100, status: "pending" }).onConflictDoUpdate({ target: [admitCardJobs.runId, admitCardJobs.candidateId], set: { priority: 100, status: "pending", leaseUntil: null, lastError: null, updatedAt: new Date() } }).returning({ id: admitCardJobs.id, status: admitCardJobs.status });
  });
  res.status(202).json({ candidateId, runId: run.id, photoVersion: version, job, priority: 100 });
});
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
  const chunk = await db.transaction(async (tx) => {
    const [stored] = await tx.insert(scanChunks).values({ batchId: batch.id, chunkIndex, checksum, objectKey, contentType: contentType || "application/octet-stream", byteLength: bytes.length, validImage: valid }).onConflictDoNothing().returning();
    if (stored) await tx.insert(scanOutboxEvents).values({ eventType: "scan.chunk.received", schemaVersion: 1, payload: { batchId: batch.id, chunkIndex, checksum, objectKey } });
    if (stored && !valid) {
      await tx.update(scanBatches).set({ status: "quarantined", quarantineReason: "unsupported_or_corrupt_image_header" }).where(eq(scanBatches.id, batch.id));
      await tx.insert(scanOperatorAlerts).values({ batchId: batch.id, status: "pending" }).onConflictDoNothing();
    }
    return stored;
  });
  if (!valid) { console.warn(JSON.stringify({ event: "scan_chunk_quarantined", batchId: batch.id, chunkIndex, checksum })); return res.status(422).json({ error: "corrupt_image_quarantined", chunkId: chunk?.id ?? null }); }
  if (!chunk) { const [stored] = await db.select().from(scanChunks).where(and(eq(scanChunks.batchId, batch.id), eq(scanChunks.chunkIndex, chunkIndex))).limit(1); if (stored?.checksum !== checksum) return res.status(409).json({ error: "chunk_already_uploaded_with_different_checksum" }); return res.status(200).json({ chunk: stored, replayed: true, batchStatus: batch.status }); }
  res.status(201).json({ chunk, replayed: false, batchStatus: batch.status });
});
app.get("/scans/quarantine", async (req, res) => {
  const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 50))); const offset = Math.max(0, Number(req.query.offset ?? 0));
  const batches = await db.select().from(scanBatches).where(eq(scanBatches.status, "quarantined")).orderBy(asc(scanBatches.createdAt)).limit(limit).offset(offset);
  const items = await Promise.all(batches.map(async (batch) => {
    const [alert] = await db.select().from(scanOperatorAlerts).where(eq(scanOperatorAlerts.batchId, batch.id)).limit(1);
    const reviews = await db.select().from(scanQuarantineReviews).where(eq(scanQuarantineReviews.batchId, batch.id)).orderBy(asc(scanQuarantineReviews.createdAt));
    const chunks = await db.select().from(scanChunks).where(eq(scanChunks.batchId, batch.id)).orderBy(asc(scanChunks.chunkIndex));
    return { batch, alert: alert ?? null, reviews, chunks };
  }));
  res.json({ items, limit, offset });
});
app.post("/scans/batches/:batchId/reviews", async (req, res) => {
  const { idempotencyKey, reviewerId, decision, note } = req.body ?? {};
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || typeof reviewerId !== "string" || !reviewerId.trim() || !["rescan_requested", "confirmed_unreadable"].includes(decision) || typeof note !== "string" || note.trim().length < 3) return res.status(400).json({ error: "idempotencyKey_reviewerId_valid_decision_and_note_required" });
  const [batch] = await db.select().from(scanBatches).where(eq(scanBatches.id, req.params.batchId)).limit(1);
  if (!batch) return res.status(404).json({ error: "scan_batch_not_found" });
  if (batch.status !== "quarantined") return res.status(409).json({ error: "batch_not_quarantined" });
  const normalized = { batchId: batch.id, reviewerId: reviewerId.trim(), decision, note: note.trim() };
  const requestHash = sha256(JSON.stringify(normalized));
  const [existing] = await db.select().from(scanQuarantineReviews).where(eq(scanQuarantineReviews.idempotencyKey, idempotencyKey.trim())).limit(1);
  if (existing) {
    const existingHash = sha256(JSON.stringify({ batchId: existing.batchId, reviewerId: existing.reviewerId, decision: existing.decision, note: existing.note }));
    return existingHash === requestHash ? res.status(200).json({ review: existing, reused: true }) : res.status(409).json({ error: "idempotency_key_payload_mismatch" });
  }
  const result = await db.transaction(async (tx) => {
    const [review] = await tx.insert(scanQuarantineReviews).values({ batchId: batch.id, idempotencyKey: idempotencyKey.trim(), reviewerId: normalized.reviewerId, decision, note: normalized.note }).onConflictDoNothing().returning();
    if (review) await tx.update(scanOperatorAlerts).set({ status: "acknowledged", acknowledgedBy: normalized.reviewerId, acknowledgedAt: new Date() }).where(eq(scanOperatorAlerts.batchId, batch.id));
    return review;
  });
  if (result) return res.status(201).json({ review: result, reused: false, batchStatus: batch.status });
  const [raced] = await db.select().from(scanQuarantineReviews).where(eq(scanQuarantineReviews.idempotencyKey, idempotencyKey.trim())).limit(1);
  if (!raced) return res.status(409).json({ error: "review_write_conflict" });
  const racedHash = sha256(JSON.stringify({ batchId: raced.batchId, reviewerId: raced.reviewerId, decision: raced.decision, note: raced.note }));
  return racedHash === requestHash ? res.status(200).json({ review: raced, reused: true }) : res.status(409).json({ error: "idempotency_key_payload_mismatch" });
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
  try { for (const [question, rule] of Object.entries(key as Record<string, { answer?: unknown; marks?: unknown; dropped?: unknown }>)) { const accepted = Array.isArray(rule.answer) ? rule.answer : [rule.answer]; if (!question || !accepted.length || accepted.some((answer) => typeof answer !== "string" || !answer.trim()) || !Number.isInteger(rule.marks) || Number(rule.marks) < 0 || (rule.dropped !== undefined && typeof rule.dropped !== "boolean")) return res.status(400).json({ error: `invalid_answer_key_rule:${question}` }); } } catch { return res.status(400).json({ error: "invalid_answer_key" }); }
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
  const examCode = req.params.examCode; const { candidateId, answers, shiftId = "shift-unknown", dateOfBirth = null, sourceChunkId = null } = req.body ?? {};
  if (typeof candidateId !== "string" || !candidateId.trim() || !answers || typeof answers !== "object" || Array.isArray(answers)) return res.status(400).json({ error: "candidateId_and_answers_required" });
  if (typeof shiftId !== "string" || !shiftId.trim() || (dateOfBirth !== null && (typeof dateOfBirth !== "string" || Number.isNaN(Date.parse(dateOfBirth)))) || (sourceChunkId !== null && (typeof sourceChunkId !== "string" || !/^[0-9a-f-]{36}$/i.test(sourceChunkId)))) return res.status(400).json({ error: "valid_shift_date_of_birth_and_optional_source_chunk_required" });
  if (sourceChunkId) {
    const [chunk] = await db.select().from(scanChunks).where(eq(scanChunks.id, sourceChunkId)).limit(1);
    if (!chunk?.verifiedAt) return res.status(409).json({ error: "answer_sheet_chunk_not_verified" });
    const [batch] = await db.select().from(scanBatches).where(eq(scanBatches.id, chunk.batchId)).limit(1);
    if (batch?.status !== "complete") return res.status(409).json({ error: "answer_sheet_batch_not_complete" });
  }
  const answerSnapshot = Object.fromEntries(Object.entries(answers as Record<string, unknown>).sort(([a],[b])=>a.localeCompare(b)));
  const submissionHash = sha256(JSON.stringify({ answers: answerSnapshot, shiftId, dateOfBirth, sourceChunkId }));
  const [existing] = await db.select().from(candidateSubmissions).where(and(eq(candidateSubmissions.examCode, examCode), eq(candidateSubmissions.candidateId, candidateId))).limit(1);
  if (existing) return existing.submissionHash === submissionHash ? res.status(200).json({ submission: existing, reused: true }) : res.status(409).json({ error: "submission_is_immutable" });
  const [submission] = await db.insert(candidateSubmissions).values({ examCode, candidateId, shiftId, dateOfBirth, sourceChunkId, answers: answers as SubmissionAnswers, submissionHash }).onConflictDoNothing().returning();
  if (submission) return res.status(201).json({ submission, reused: false });
  const [raced] = await db.select().from(candidateSubmissions).where(and(eq(candidateSubmissions.examCode, examCode), eq(candidateSubmissions.candidateId, candidateId))).limit(1);
  return raced?.submissionHash === submissionHash ? res.status(200).json({ submission: raced, reused: true }) : res.status(409).json({ error: "submission_is_immutable" });
});
app.post("/scoring/submissions/:submissionId/recalculate", async (req, res) => {
  const [submission] = await db.select().from(candidateSubmissions).where(eq(candidateSubmissions.id, req.params.submissionId)).limit(1); if (!submission) return res.status(404).json({ error: "submission_not_found" });
  const [keyVersion] = req.body?.answerKeyVersionId ? await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.id, String(req.body.answerKeyVersionId)), eq(answerKeyVersions.examCode, submission.examCode))).limit(1) : await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.examCode, submission.examCode), eq(answerKeyVersions.isCurrent, true))).limit(1);
  if (!keyVersion) return res.status(409).json({ error: "answer_key_version_not_found" });
  const [sourceChunk] = submission.sourceChunkId ? await db.select().from(scanChunks).where(eq(scanChunks.id, submission.sourceChunkId)).limit(1) : [undefined];
  const score = scoreSubmission({ answers: submission.answers, answerKey: keyVersion.key, normalizationVersion: keyVersion.normalizationVersion, scorerVersion: keyVersion.scorerVersion, changeReason: keyVersion.changeReason });
  const result = await db.transaction(async (tx) => {
    const [inserted] = await tx.insert(scoreRevisions).values({ submissionId: submission.id, answerKeyVersionId: keyVersion.id, scorerVersion: keyVersion.scorerVersion, rawScore: score.rawScore, maxScore: score.maxScore, percentageBasisPoints: Math.round(score.percentage * 100), provenance: { ...score.provenance, droppedQuestions: score.droppedQuestions, createdFromSubmissionId: submission.id, answerKeyVersion: keyVersion.version, ...(sourceChunk ? { sourceChunkId: sourceChunk.id, sourceChunkChecksum: sourceChunk.checksum, sourceImageObjectKey: sourceChunk.objectKey } : {}) } }).onConflictDoNothing().returning();
    const [revision] = inserted ? [inserted] : await tx.select().from(scoreRevisions).where(and(eq(scoreRevisions.submissionId, submission.id), eq(scoreRevisions.answerKeyVersionId, keyVersion.id), eq(scoreRevisions.scorerVersion, keyVersion.scorerVersion))).limit(1);
    if (inserted && score.reviewReasons.length) await tx.insert(manualReviewItems).values(score.reviewReasons.map((reason) => ({ scoreRevisionId: revision.id, reason, status: "open" }))).onConflictDoNothing();
    return { revision, reused: !inserted };
  });
  res.status(result.reused ? 200 : 201).json({ revision: result.revision, percentage: score.percentage, droppedQuestions: score.droppedQuestions, reviewReasons: score.reviewReasons, reused: result.reused });
});
app.post("/scoring/exams/:examCode/recalculation-jobs", async (req, res) => {
  const examCode = req.params.examCode;
  const [keyVersion] = req.body?.answerKeyVersionId ? await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.id, String(req.body.answerKeyVersionId)), eq(answerKeyVersions.examCode, examCode))).limit(1) : await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.examCode, examCode), eq(answerKeyVersions.isCurrent, true))).limit(1);
  if (!keyVersion) return res.status(409).json({ error: "answer_key_version_not_found" });
  const submissions = await db.select({ id: candidateSubmissions.id }).from(candidateSubmissions).where(eq(candidateSubmissions.examCode, examCode));
  if (!submissions.length) return res.status(409).json({ error: "exam_has_no_submissions" });
  const created = await db.insert(scoreJobs).values(submissions.map((submission) => ({ submissionId: submission.id, answerKeyVersionId: keyVersion.id, status: "pending" }))).onConflictDoNothing().returning({ id: scoreJobs.id });
  res.status(202).json({ examCode, answerKeyVersionId: keyVersion.id, submissionCount: submissions.length, enqueued: created.length, reused: submissions.length - created.length });
});
app.get("/scoring/exams/:examCode/recalculation-jobs", async (req, res) => {
  const [keyVersion] = req.query.answerKeyVersionId ? await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.id, String(req.query.answerKeyVersionId)), eq(answerKeyVersions.examCode, req.params.examCode))).limit(1) : await db.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.examCode, req.params.examCode), eq(answerKeyVersions.isCurrent, true))).limit(1);
  if (!keyVersion) return res.status(404).json({ error: "answer_key_version_not_found" });
  const jobs = await db.select({ status: scoreJobs.status, attempts: scoreJobs.attempts }).from(scoreJobs).innerJoin(candidateSubmissions, eq(scoreJobs.submissionId, candidateSubmissions.id)).where(and(eq(candidateSubmissions.examCode, req.params.examCode), eq(scoreJobs.answerKeyVersionId, keyVersion.id)));
  const counts = jobs.reduce<Record<string, number>>((acc, job) => { acc[job.status] = (acc[job.status] ?? 0) + 1; return acc; }, {});
  res.json({ examCode: req.params.examCode, answerKeyVersionId: keyVersion.id, total: jobs.length, counts, attempts: jobs.reduce((sum, job) => sum + job.attempts, 0) });
});
app.post("/results/:examCode/publications", async (req, res) => {
  const examCode = req.params.examCode;
  const { announcedAt, reason } = req.body ?? {};
  const announceDate = typeof announcedAt === "string" ? new Date(announcedAt) : null;
  if (!announceDate || Number.isNaN(announceDate.getTime()) || typeof reason !== "string" || reason.trim().length < 3) return res.status(400).json({ error: "valid_announcedAt_and_reason_required" });
  try {
    const created = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${examCode}))`);
      const [keyVersion] = await tx.select().from(answerKeyVersions).where(and(eq(answerKeyVersions.examCode, examCode), eq(answerKeyVersions.isCurrent, true))).limit(1);
      if (!keyVersion) throw new Error("final_answer_key_not_found");
      const submissions = await tx.select().from(candidateSubmissions).where(eq(candidateSubmissions.examCode, examCode));
      if (!submissions.length) throw new Error("exam_has_no_submissions");
      const scores = await tx.select({ submission: candidateSubmissions, revision: scoreRevisions }).from(candidateSubmissions).innerJoin(scoreRevisions, eq(candidateSubmissions.id, scoreRevisions.submissionId)).where(and(eq(candidateSubmissions.examCode, examCode), eq(scoreRevisions.answerKeyVersionId, keyVersion.id)));
      if (scores.length !== submissions.length) throw new Error(`final_key_scoring_incomplete:${scores.length}/${submissions.length}`);
      const [same] = await tx.select().from(resultPublications).where(and(eq(resultPublications.examCode, examCode), eq(resultPublications.answerKeyVersionId, keyVersion.id), eq(resultPublications.announcedAt, announceDate))).limit(1);
      if (same) return { publication: same, reused: true };
      const previous = await tx.select({ revision: resultPublications.revision }).from(resultPublications).where(eq(resultPublications.examCode, examCode)).orderBy(desc(resultPublications.revision)).limit(1);
      const [publication] = await tx.insert(resultPublications).values({ examCode, revision: (previous[0]?.revision ?? 0) + 1, answerKeyVersionId: keyVersion.id, announcedAt: announceDate, reason: reason.trim(), status: "scheduled" }).returning();
      if (!publication) throw new Error("result_publication_insert_failed");
      const entries = scores.map(({ submission, revision }) => {
        const shiftId = submission.shiftId;
        const ruleEntries = Object.entries(keyVersion.key);
        let wrongCount = 0;
        for (const [question, rule] of ruleEntries) {
          if (rule.dropped) continue;
          const answer = submission.answers[question];
          if (answer === null || answer === undefined || answer === "") continue;
          const accepted = Array.isArray(rule.answer) ? rule.answer : [rule.answer];
          if (!accepted.some((value) => String(value).trim().toUpperCase() === String(answer).trim().toUpperCase())) wrongCount++;
        }
        return { submission, revision, shiftId, wrongCount };
      });
      const allScores = entries.map((item) => item.revision.rawScore);
      const overallMean = allScores.reduce((sum, score) => sum + score, 0) / allScores.length;
      const overallStd = Math.sqrt(allScores.reduce((sum, score) => sum + (score - overallMean) ** 2, 0) / allScores.length);
      const shifts = new Map<string, number[]>();
      for (const entry of entries) shifts.set(entry.shiftId, [...(shifts.get(entry.shiftId) ?? []), entry.revision.rawScore]);
      const shiftStats = new Map([...shifts.entries()].map(([shiftId, values]) => {
        const mean = values.reduce((sum, score) => sum + score, 0) / values.length;
        const standardDeviation = Math.sqrt(values.reduce((sum, score) => sum + (score - mean) ** 2, 0) / values.length);
        return [shiftId, { mean, standardDeviation }];
      }));
      const ranked = entries.map((entry) => {
        const stats = shiftStats.get(entry.shiftId)!;
        const normalized = stats.standardDeviation === 0 ? overallMean : ((entry.revision.rawScore - stats.mean) / stats.standardDeviation) * overallStd + overallMean;
        return { ...entry, normalized, normalizedScoreBasisPoints: Math.round(normalized * 100), provenance: { ...(entry.revision.provenance as Record<string, unknown>), resultRevision: publication.revision, answerKeyVersion: keyVersion.version, shiftMean: stats.mean, shiftStandardDeviation: stats.standardDeviation, overallMean, overallStandardDeviation: overallStd, normalizedScore: Math.round(normalized * 100) / 100 } };
      }).sort((a, b) => b.normalized - a.normalized || a.wrongCount - b.wrongCount || String(a.submission.dateOfBirth ?? "9999-12-31").localeCompare(String(b.submission.dateOfBirth ?? "9999-12-31")) || a.submission.candidateId.localeCompare(b.submission.candidateId));
      await tx.insert(resultReadModel).values(ranked.map((item, index) => ({ publicationId: publication.id, examCode, candidateId: item.submission.candidateId, scoreRevisionId: item.revision.id, rank: index + 1, rawScore: item.revision.rawScore, normalizedScoreBasisPoints: item.normalizedScoreBasisPoints, shiftId: item.shiftId, answerKeyVersionId: keyVersion.id, provenance: item.provenance })));
      await tx.insert(notificationJobs).values(ranked.map((item, index) => ({ eventType: "candidate.result.published", candidateId: item.submission.candidateId, referenceId: publication.id, channel: "sms", dedupeKey: `result:${examCode}:r${publication.revision}:c${item.submission.candidateId}:sms`, payload: { examCode, publicationId: publication.id, revision: publication.revision, rank: index + 1, normalizedScoreBasisPoints: item.normalizedScoreBasisPoints }, status: "pending", availableAt: announceDate, nextAttemptAt: announceDate }))).onConflictDoNothing();
      return { publication, reused: false };
    });
    res.status(created.reused ? 200 : 201).json(created);
  } catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : "result_publication_failed" }); }
});
const visiblePublication = async (examCode: string) => {
  const publications = await db.select().from(resultPublications).where(eq(resultPublications.examCode, examCode)).orderBy(desc(resultPublications.revision));
  return publications.find((publication) => publication.announcedAt.getTime() <= Date.now());
};
app.get("/results/:examCode/candidates/:candidateId", async (req, res) => {
  const publication = await visiblePublication(req.params.examCode);
  if (!publication) return res.status(404).json({ error: "result_not_published" });
  const [result] = await db.select().from(resultReadModel).where(and(eq(resultReadModel.publicationId, publication.id), eq(resultReadModel.candidateId, req.params.candidateId))).limit(1);
  if (!result) return res.status(404).json({ error: "candidate_result_not_found" });
  res.json({ publication: { revision: publication.revision, announcedAt: publication.announcedAt, reason: publication.reason }, result });
});
app.get("/results/:examCode", async (req, res) => {
  const publication = await visiblePublication(req.params.examCode);
  if (!publication) return res.status(404).json({ error: "result_not_published" });
  const limit = Math.max(1, Math.min(500, Number(req.query.limit ?? 100)));
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  const results = await db.select().from(resultReadModel).where(eq(resultReadModel.publicationId, publication.id)).orderBy(asc(resultReadModel.rank)).limit(limit).offset(offset);
  res.json({ publication: { revision: publication.revision, announcedAt: publication.announcedAt, reason: publication.reason }, results, limit, offset });
});
app.get("/notifications/exams/:examCode/status", async (req, res) => {
  const jobs = await db.select({ candidateId: notificationJobs.candidateId, channel: notificationJobs.channel, status: notificationJobs.status, attempts: notificationJobs.attempts, dedupeKey: notificationJobs.dedupeKey }).from(notificationJobs).where(sql`${notificationJobs.payload}->>'examCode' = ${req.params.examCode}`);
  const counts = jobs.reduce<Record<string, number>>((acc, job) => { const key = `${job.channel}:${job.status}`; acc[key] = (acc[key] ?? 0) + 1; return acc; }, {});
  const delivered = new Set(jobs.filter((job) => job.status === "delivered").map((job) => job.candidateId));
  const [smsRate] = await db.select({ sentCount: notificationRateLimits.sentCount }).from(notificationRateLimits).where(eq(notificationRateLimits.provider, "sms"));
  res.json({ examCode: req.params.examCode, totalJobs: jobs.length, counts, candidatesWithDelivery: delivered.size, candidateCount: new Set(jobs.map((job) => job.candidateId)).size, duplicateChannelKeys: jobs.length - new Set(jobs.map((job) => job.dedupeKey)).size, smsCurrentWindowCount: smsRate?.sentCount ?? 0, smsPerSecondLimit: 100 });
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
