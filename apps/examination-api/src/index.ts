import express from "express";
import { and, asc, eq, sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { allocationRuns, admitCardJobs, admitCards, seatAllocations } from "./db/schema.js";
import { allocateSeats, type AllocationInput } from "./allocation/allocation-domain.js";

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
});app.listen(port, "0.0.0.0", () => console.log(`examination-api listening on port ${port}`));
