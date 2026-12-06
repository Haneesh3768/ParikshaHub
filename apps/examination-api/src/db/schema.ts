import { pgTable, uuid, text, integer, boolean, timestamp, jsonb, uniqueIndex } from "drizzle-orm/pg-core";

export const examApplicants = pgTable("exam_applicants", {
  id: uuid("id").defaultRandom().primaryKey(), candidateId: text("candidate_id").notNull().unique(), applicationTime: timestamp("application_time", { withTimezone: true }).notNull(), preferences: jsonb("preferences").$type<string[]>().notNull(), shiftId: text("shift_id").notNull(), needsGroundFloor: boolean("needs_ground_floor").notNull().default(false), requiresScribe: boolean("requires_scribe").notNull().default(false),
});
export const centerShiftCapacities = pgTable("center_shift_capacities", {
  id: uuid("id").defaultRandom().primaryKey(), centerId: text("center_id").notNull(), shiftId: text("shift_id").notNull(), general: integer("general").notNull(), groundOnly: integer("ground_only").notNull(), scribeOnly: integer("scribe_only").notNull(), dual: integer("dual").notNull(),
}, (t) => [uniqueIndex("center_shift_unique").on(t.centerId, t.shiftId)]);
export const allocationRuns = pgTable("allocation_runs", {
  id: uuid("id").defaultRandom().primaryKey(), examDate: text("exam_date").notNull(), inputHash: text("input_hash").notNull().unique(), inputSnapshot: jsonb("input_snapshot").notNull(), status: text("status").notNull(), isCurrent: boolean("is_current").notNull().default(false), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
export const seatAllocations = pgTable("seat_allocations", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), centerId: text("center_id").notNull(), shiftId: text("shift_id").notNull(), preferenceRank: integer("preference_rank").notNull(), seatClass: text("seat_class").notNull(),
}, (t) => [uniqueIndex("run_candidate_unique").on(t.runId, t.candidateId)]);
export const admitCardJobs = pgTable("admit_card_jobs", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), status: text("status").notNull().default("pending"), attempts: integer("attempts").notNull().default(0), leaseUntil: timestamp("lease_until", { withTimezone: true }), lastError: text("last_error"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("admit_card_job_run_candidate_unique").on(t.runId, t.candidateId)]);
export const admitCards = pgTable("admit_cards", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), centerId: text("center_id").notNull(), shiftId: text("shift_id").notNull(), version: integer("version").notNull(), objectKey: text("object_key").notNull(), qrToken: text("qr_token").notNull().unique(), active: boolean("active").notNull().default(true), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("admit_card_run_candidate_version_unique").on(t.runId, t.candidateId, t.version)]);

export const scanBatches = pgTable("scan_batches", {
  id: uuid("id").defaultRandom().primaryKey(), idempotencyKey: text("idempotency_key").notNull().unique(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), totalChunks: integer("total_chunks").notNull(), status: text("status").notNull().default("receiving"), manifestChecksum: text("manifest_checksum"), quarantineReason: text("quarantine_reason"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(), completedAt: timestamp("completed_at", { withTimezone: true }),
});
export const scanChunks = pgTable("scan_chunks", {
  id: uuid("id").defaultRandom().primaryKey(), batchId: uuid("batch_id").notNull().references(() => scanBatches.id), chunkIndex: integer("chunk_index").notNull(), checksum: text("checksum").notNull(), objectKey: text("object_key").notNull(), contentType: text("content_type").notNull(), byteLength: integer("byte_length").notNull(), validImage: boolean("valid_image").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("scan_batch_chunk_unique").on(t.batchId, t.chunkIndex)]);