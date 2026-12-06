import { pgTable, uuid, text, integer, boolean, timestamp, jsonb, uniqueIndex } from "drizzle-orm/pg-core";

import { real } from "drizzle-orm/pg-core";

export const examApplicants = pgTable("exam_applicants", {
  id: uuid("id").defaultRandom().primaryKey(), candidateId: text("candidate_id").notNull().unique(), applicationTime: timestamp("application_time", { withTimezone: true }).notNull(), preferences: jsonb("preferences").$type<string[]>().notNull(), shiftId: text("shift_id").notNull(), needsGroundFloor: boolean("needs_ground_floor").notNull().default(false), requiresScribe: boolean("requires_scribe").notNull().default(false),
});
export const centerShiftCapacities = pgTable("center_shift_capacities", {
  id: uuid("id").defaultRandom().primaryKey(), centerId: text("center_id").notNull(), shiftId: text("shift_id").notNull(), general: integer("general").notNull(), groundOnly: integer("ground_only").notNull(), scribeOnly: integer("scribe_only").notNull(), dual: integer("dual").notNull(),
}, (t) => [uniqueIndex("center_shift_unique").on(t.centerId, t.shiftId)]);
export const allocationRuns = pgTable("allocation_runs", {
  id: uuid("id").defaultRandom().primaryKey(), parentRunId: uuid("parent_run_id"), changeReason: text("change_reason"), examDate: text("exam_date").notNull(), inputHash: text("input_hash").notNull().unique(), inputSnapshot: jsonb("input_snapshot").notNull(), status: text("status").notNull(), isCurrent: boolean("is_current").notNull().default(false), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
export const seatAllocations = pgTable("seat_allocations", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), centerId: text("center_id").notNull(), shiftId: text("shift_id").notNull(), preferenceRank: integer("preference_rank").notNull(), seatClass: text("seat_class").notNull(),
}, (t) => [uniqueIndex("run_candidate_unique").on(t.runId, t.candidateId)]);
export const admitCardJobs = pgTable("admit_card_jobs", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), priority: integer("priority").notNull().default(0), status: text("status").notNull().default("pending"), attempts: integer("attempts").notNull().default(0), leaseUntil: timestamp("lease_until", { withTimezone: true }), lastError: text("last_error"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("admit_card_job_run_candidate_unique").on(t.runId, t.candidateId)]);
export const admitCards = pgTable("admit_cards", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), centerId: text("center_id").notNull(), shiftId: text("shift_id").notNull(), version: integer("version").notNull(), photoVersion: integer("photo_version").notNull().default(0), objectKey: text("object_key").notNull(), qrToken: text("qr_token").notNull().unique(), active: boolean("active").notNull().default(true), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("admit_card_run_candidate_version_unique").on(t.runId, t.candidateId, t.version)]);

export const scanBatches = pgTable("scan_batches", {
  id: uuid("id").defaultRandom().primaryKey(), idempotencyKey: text("idempotency_key").notNull().unique(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), totalChunks: integer("total_chunks").notNull(), status: text("status").notNull().default("receiving"), manifestChecksum: text("manifest_checksum"), quarantineReason: text("quarantine_reason"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(), completedAt: timestamp("completed_at", { withTimezone: true }),
});
export const scanChunks = pgTable("scan_chunks", {
  id: uuid("id").defaultRandom().primaryKey(), batchId: uuid("batch_id").notNull().references(() => scanBatches.id), chunkIndex: integer("chunk_index").notNull(), checksum: text("checksum").notNull(), objectKey: text("object_key").notNull(), contentType: text("content_type").notNull(), byteLength: integer("byte_length").notNull(), validImage: boolean("valid_image").notNull(), verifiedAt: timestamp("verified_at", { withTimezone: true }), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("scan_batch_chunk_unique").on(t.batchId, t.chunkIndex)]);
export const scanOperatorAlerts = pgTable("scan_operator_alerts", {
  id: uuid("id").defaultRandom().primaryKey(), batchId: uuid("batch_id").notNull().references(() => scanBatches.id), status: text("status").notNull().default("pending"), acknowledgedBy: text("acknowledged_by"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(), acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
}, (t) => [uniqueIndex("scan_operator_alert_batch_unique").on(t.batchId)]);
export const scanQuarantineReviews = pgTable("scan_quarantine_reviews", {
  id: uuid("id").defaultRandom().primaryKey(), batchId: uuid("batch_id").notNull().references(() => scanBatches.id), idempotencyKey: text("idempotency_key").notNull().unique(), reviewerId: text("reviewer_id").notNull(), decision: text("decision").notNull(), note: text("note").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
export const answerKeyVersions = pgTable("answer_key_versions", {
  id: uuid("id").defaultRandom().primaryKey(), examCode: text("exam_code").notNull(), version: integer("version").notNull(), key: jsonb("answer_key").$type<Record<string, { answer: string | string[]; marks: number; dropped?: boolean }>>().notNull(), normalizationVersion: text("normalization_version").notNull(), scorerVersion: text("scorer_version").notNull(), changeReason: text("change_reason").notNull(), isCurrent: boolean("is_current").notNull().default(false), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("answer_key_exam_version_unique").on(t.examCode, t.version)]);
export const candidateSubmissions = pgTable("candidate_submissions", {
  id: uuid("id").defaultRandom().primaryKey(), examCode: text("exam_code").notNull(), candidateId: text("candidate_id").notNull(), shiftId: text("shift_id").notNull().default("shift-unknown"), dateOfBirth: text("date_of_birth"), sourceChunkId: uuid("source_chunk_id").references(() => scanChunks.id), answers: jsonb("answers").$type<Record<string, string | number | null>>().notNull(), submissionHash: text("submission_hash").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("submission_exam_candidate_unique").on(t.examCode, t.candidateId)]);
export const scoreRevisions = pgTable("score_revisions", {
  id: uuid("id").defaultRandom().primaryKey(), submissionId: uuid("submission_id").notNull().references(() => candidateSubmissions.id), answerKeyVersionId: uuid("answer_key_version_id").notNull().references(() => answerKeyVersions.id), scorerVersion: text("scorer_version").notNull(), rawScore: real("raw_score").notNull(), maxScore: integer("max_score").notNull(), percentageBasisPoints: integer("percentage_basis_points").notNull(), provenance: jsonb("provenance").$type<Record<string, unknown>>().notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("score_submission_key_scorer_unique").on(t.submissionId, t.answerKeyVersionId, t.scorerVersion)]);
export const manualReviewItems = pgTable("manual_review_items", {
  id: uuid("id").defaultRandom().primaryKey(), scoreRevisionId: uuid("score_revision_id").notNull().references(() => scoreRevisions.id), reason: text("reason").notNull(), status: text("status").notNull().default("open"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("manual_review_revision_reason_unique").on(t.scoreRevisionId, t.reason)]);
export const scoreJobs = pgTable("score_jobs", {
  id: uuid("id").defaultRandom().primaryKey(), submissionId: uuid("submission_id").notNull().references(() => candidateSubmissions.id), answerKeyVersionId: uuid("answer_key_version_id").notNull().references(() => answerKeyVersions.id), status: text("status").notNull().default("pending"), attempts: integer("attempts").notNull().default(0), leaseUntil: timestamp("lease_until", { withTimezone: true }), lastError: text("last_error"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(), updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("score_job_submission_key_unique").on(t.submissionId, t.answerKeyVersionId)]);
export const resultPublications = pgTable("result_publications", {
  id: uuid("id").defaultRandom().primaryKey(), examCode: text("exam_code").notNull(), revision: integer("revision").notNull(), answerKeyVersionId: uuid("answer_key_version_id").notNull().references(() => answerKeyVersions.id), announcedAt: timestamp("announced_at", { withTimezone: true }).notNull(), reason: text("reason").notNull(), status: text("status").notNull().default("scheduled"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("result_publication_exam_revision_unique").on(t.examCode, t.revision)]);
export const resultReadModel = pgTable("result_read_model", {
  id: uuid("id").defaultRandom().primaryKey(), publicationId: uuid("publication_id").notNull().references(() => resultPublications.id), examCode: text("exam_code").notNull(), candidateId: text("candidate_id").notNull(), scoreRevisionId: uuid("score_revision_id").notNull().references(() => scoreRevisions.id), rank: integer("rank").notNull(), rawScore: real("raw_score").notNull(), normalizedScoreBasisPoints: integer("normalized_score_basis_points").notNull(), shiftId: text("shift_id").notNull(), answerKeyVersionId: uuid("answer_key_version_id").notNull().references(() => answerKeyVersions.id), provenance: jsonb("provenance").$type<Record<string, unknown>>().notNull(),
}, (t) => [uniqueIndex("result_model_publication_candidate_unique").on(t.publicationId, t.candidateId), uniqueIndex("result_model_publication_rank_unique").on(t.publicationId, t.rank)]);
export const notificationJobs = pgTable("notification_jobs", {
  id: uuid("id").defaultRandom().primaryKey(), eventType: text("event_type").notNull(), candidateId: text("candidate_id").notNull(), referenceId: text("reference_id").notNull(), channel: text("channel").notNull(), dedupeKey: text("dedupe_key").notNull().unique(), payload: jsonb("payload").$type<Record<string, unknown>>().notNull(), status: text("status").notNull().default("pending"), attempts: integer("attempts").notNull().default(0), availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(), nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(), leaseUntil: timestamp("lease_until", { withTimezone: true }), vendorDropped: boolean("vendor_dropped").notNull().default(false), deliveredAt: timestamp("delivered_at", { withTimezone: true }), lastError: text("last_error"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
export const notificationRateLimits = pgTable("notification_rate_limits", {
  provider: text("provider").primaryKey(), windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(), sentCount: integer("sent_count").notNull().default(0),
});
export const scanOutboxEvents = pgTable("scan_outbox_events", {
  id: uuid("id").defaultRandom().primaryKey(), eventType: text("event_type").notNull(), schemaVersion: integer("schema_version").notNull().default(1), payload: jsonb("payload").$type<Record<string, unknown>>().notNull(), occurredAt: timestamp("occurred_at", { withTimezone: true }).defaultNow().notNull(), publishedAt: timestamp("published_at", { withTimezone: true }), attempts: integer("attempts").notNull().default(0),
});
export const processedScanEvents = pgTable("processed_scan_events", {
  eventId: uuid("event_id").primaryKey(), processedAt: timestamp("processed_at", { withTimezone: true }).defaultNow().notNull(),
});
export const candidatePhotos = pgTable("candidate_photos", {
  candidateId: text("candidate_id").primaryKey(), objectKey: text("object_key").notNull(), checksum: text("checksum").notNull(), version: integer("version").notNull(), updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
export const centerCancellations = pgTable("center_cancellations", {
  id: uuid("id").defaultRandom().primaryKey(), parentRunId: uuid("parent_run_id").notNull().references(() => allocationRuns.id), newRunId: uuid("new_run_id").notNull().references(() => allocationRuns.id), centerId: text("center_id").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("center_cancellation_run_center_unique").on(t.parentRunId, t.centerId)]);
export const candidateNotifications = pgTable("candidate_notifications", {
  id: uuid("id").defaultRandom().primaryKey(), runId: uuid("run_id").notNull().references(() => allocationRuns.id), candidateId: text("candidate_id").notNull(), eventType: text("event_type").notNull(), dedupeKey: text("dedupe_key").notNull().unique(), payload: jsonb("payload").$type<Record<string, unknown>>().notNull(), status: text("status").notNull().default("pending"), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
