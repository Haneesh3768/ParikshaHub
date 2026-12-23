-- CreateTable
CREATE TABLE "scoring"."answer_key_versions" (
    "id" UUID NOT NULL,
    "shift_code" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "key_type" TEXT NOT NULL,
    "entries_json" JSONB NOT NULL,
    "notes" TEXT,
    "published_by" TEXT NOT NULL,
    "published_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "answer_key_versions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scoring"."sheet_projections" (
    "sheet_id" UUID NOT NULL,
    "seq_index" BIGSERIAL NOT NULL,
    "sheet_code" TEXT NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_code" TEXT NOT NULL,
    "image_object_key" TEXT NOT NULL,
    "image_sha256" TEXT NOT NULL,
    "responses_json" JSONB NOT NULL,
    "attendance_status" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sheet_projections_pkey" PRIMARY KEY ("sheet_id")
);

CREATE TABLE "scoring"."candidate_scores" (
    "id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "sheet_id" UUID NOT NULL,
    "sheet_sha256" TEXT NOT NULL,
    "shift_code" TEXT NOT NULL,
    "answer_key_id" UUID NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "scoring_version" INTEGER NOT NULL,
    "quarter_points" INTEGER NOT NULL,
    "raw_score" DECIMAL(6,2) NOT NULL,
    "correct_count" INTEGER NOT NULL,
    "incorrect_count" INTEGER NOT NULL,
    "blank_count" INTEGER NOT NULL,
    "dropped_count" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SCORED',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "scored_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "candidate_scores_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scoring"."objections" (
    "id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_code" TEXT NOT NULL,
    "question_number" INTEGER NOT NULL,
    "claimed_option" TEXT,
    "rationale" TEXT NOT NULL,
    "fee_paise" INTEGER NOT NULL DEFAULT 5000,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "decision_note" TEXT,
    "refund_status" TEXT NOT NULL DEFAULT 'NONE',
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "adjudicated_at" TIMESTAMPTZ,

    CONSTRAINT "objections_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_objection_question" CHECK ("question_number" >= 1 AND "question_number" <= 150)
);

CREATE TABLE "scoring"."scoring_jobs" (
    "id" UUID NOT NULL,
    "shift_code" TEXT NOT NULL,
    "answer_key_id" UUID NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "scoring_version" INTEGER NOT NULL,
    "job_mode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "total_sheets" INTEGER NOT NULL,
    "last_seq_cursor" BIGINT NOT NULL DEFAULT 0,
    "processed_count" INTEGER NOT NULL DEFAULT 0,
    "flagged_absent_count" INTEGER NOT NULL DEFAULT 0,
    "output_hash" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ,

    CONSTRAINT "scoring_jobs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scoring"."outbox_events" (
    "id" UUID NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "idempotency_key" TEXT NOT NULL,
    "correlation_id" TEXT NOT NULL,
    "trace_id" TEXT NOT NULL,
    "producer" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "next_attempt_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scoring"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_group" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_group")
);

CREATE TABLE "scoring"."audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_role" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "before_digest" JSONB,
    "after_digest" JSONB,
    "reason" TEXT,
    "correlation_id" TEXT NOT NULL,
    "trace_id" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- Indexes & Partial Unique Constraints
CREATE UNIQUE INDEX "answer_key_versions_shift_code_version_key" ON "scoring"."answer_key_versions"("shift_code", "version");
CREATE UNIQUE INDEX "sheet_projections_sheet_code_key" ON "scoring"."sheet_projections"("sheet_code");
CREATE UNIQUE INDEX "sheet_projections_application_id_key" ON "scoring"."sheet_projections"("application_id");
CREATE UNIQUE INDEX "sheet_projections_image_sha256_key" ON "scoring"."sheet_projections"("image_sha256");
CREATE INDEX "sheet_projections_shift_code_seq_index_idx" ON "scoring"."sheet_projections"("shift_code", "seq_index");

CREATE UNIQUE INDEX "candidate_scores_application_id_answer_key_version_scoring_key" ON "scoring"."candidate_scores"("application_id", "answer_key_version", "scoring_version");
CREATE INDEX "candidate_scores_shift_code_is_active_status_idx" ON "scoring"."candidate_scores"("shift_code", "is_active", "status");
CREATE INDEX "candidate_scores_application_id_is_active_idx" ON "scoring"."candidate_scores"("application_id", "is_active");
-- Core Invariant: At most ONE active score per application
CREATE UNIQUE INDEX "uq_one_active_score_per_app" ON "scoring"."candidate_scores"("application_id") WHERE ("is_active" = true);

CREATE UNIQUE INDEX "objections_idempotency_key_key" ON "scoring"."objections"("idempotency_key");
CREATE INDEX "objections_shift_code_status_idx" ON "scoring"."objections"("shift_code", "status");
CREATE INDEX "objections_status_refund_status_idx" ON "scoring"."objections"("status", "refund_status");
CREATE UNIQUE INDEX "outbox_events_event_type_idempotency_key_key" ON "scoring"."outbox_events"("event_type", "idempotency_key");

-- Foreign Keys
ALTER TABLE "scoring"."candidate_scores" ADD CONSTRAINT "candidate_scores_answer_key_id_fkey" FOREIGN KEY ("answer_key_id") REFERENCES "scoring"."answer_key_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "scoring"."scoring_jobs" ADD CONSTRAINT "scoring_jobs_answer_key_id_fkey" FOREIGN KEY ("answer_key_id") REFERENCES "scoring"."answer_key_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-Only Audit Trigger
CREATE OR REPLACE FUNCTION "scoring".prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_scoring_audit_immutable
BEFORE UPDATE OR DELETE ON "scoring"."audit_logs"
FOR EACH ROW EXECUTE FUNCTION "scoring".prevent_audit_mutation();
