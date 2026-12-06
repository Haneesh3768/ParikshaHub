import express from "express";
import { asc, eq, sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { allocationRuns, seatAllocations } from "./db/schema.js";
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
app.listen(port, "0.0.0.0", () => console.log(`examination-api listening on port ${port}`));
