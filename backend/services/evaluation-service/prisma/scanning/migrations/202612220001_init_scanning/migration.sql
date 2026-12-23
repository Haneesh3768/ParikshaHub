-- CreateTable
CREATE TABLE "scanning"."attendance_records" (
    "id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "centre_code" TEXT NOT NULL,
    "shift_code" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'QR_GATE',
    "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scanning"."shift_reconciliations" (
    "shift_code" TEXT NOT NULL,
    "allocated_count" INTEGER NOT NULL DEFAULT 0,
    "present_count" INTEGER NOT NULL DEFAULT 0,
    "absent_count" INTEGER NOT NULL DEFAULT 0,
    "sheet_count" INTEGER NOT NULL DEFAULT 0,
    "mismatch_count" INTEGER NOT NULL DEFAULT 0,
    "state" TEXT NOT NULL DEFAULT 'PENDING_CUTOFF',
    "notes" JSONB NOT NULL DEFAULT '[]',
    "cutoff_at" TIMESTAMPTZ,
    "finalized_at" TIMESTAMPTZ,
    "finalized_by" TEXT,

    CONSTRAINT "shift_reconciliations_pkey" PRIMARY KEY ("shift_code")
);

CREATE TABLE "scanning"."scanning_batches" (
    "id" UUID NOT NULL,
    "batch_code" TEXT NOT NULL,
    "centre_code" TEXT NOT NULL,
    "shift_code" TEXT NOT NULL,
    "expected_sheets" INTEGER NOT NULL,
    "total_chunks" INTEGER NOT NULL,
    "received_chunks" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'UPLOADING',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ,

    CONSTRAINT "scanning_batches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_scanning_batch_chunks" CHECK ("total_chunks" >= 1 AND "received_chunks" >= 0 AND "received_chunks" <= "total_chunks")
);

CREATE TABLE "scanning"."scanning_batch_chunks" (
    "batch_id" UUID NOT NULL,
    "chunk_index" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "object_key" TEXT NOT NULL,
    "uploaded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scanning_batch_chunks_pkey" PRIMARY KEY ("batch_id","chunk_index")
);

CREATE TABLE "scanning"."answer_sheets" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sheet_code" TEXT NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_code" TEXT NOT NULL,
    "image_object_key" TEXT NOT NULL,
    "image_sha256" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_INGEST',
    "responses_json" JSONB,
    "omr_confidence" DOUBLE PRECISION,
    "error_reason" TEXT,
    "ingested_at" TIMESTAMPTZ,

    CONSTRAINT "answer_sheets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scanning"."manual_review_items" (
    "id" UUID NOT NULL,
    "sheet_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolved_by" TEXT,
    "resolution_note" TEXT,
    "resolved_responses_json" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ,

    CONSTRAINT "manual_review_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "scanning"."outbox_events" (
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

CREATE TABLE "scanning"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_group" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_group")
);

CREATE TABLE "scanning"."audit_logs" (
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

-- Indexes & Uniqueness
CREATE UNIQUE INDEX "attendance_records_application_id_key" ON "scanning"."attendance_records"("application_id");
CREATE INDEX "attendance_records_shift_code_status_idx" ON "scanning"."attendance_records"("shift_code", "status");
CREATE UNIQUE INDEX "scanning_batches_batch_code_key" ON "scanning"."scanning_batches"("batch_code");

CREATE UNIQUE INDEX "answer_sheets_sheet_code_key" ON "scanning"."answer_sheets"("sheet_code");
-- Core Invariant: Duplicate image uploads cannot create duplicate answer sheets or scoring ops
CREATE UNIQUE INDEX "answer_sheets_image_sha256_key" ON "scanning"."answer_sheets"("image_sha256");
CREATE INDEX "answer_sheets_application_id_idx" ON "scanning"."answer_sheets"("application_id");
CREATE INDEX "answer_sheets_shift_code_status_idx" ON "scanning"."answer_sheets"("shift_code", "status");

CREATE UNIQUE INDEX "manual_review_items_sheet_id_key" ON "scanning"."manual_review_items"("sheet_id");
CREATE INDEX "manual_review_items_status_idx" ON "scanning"."manual_review_items"("status");
CREATE UNIQUE INDEX "outbox_events_event_type_idempotency_key_key" ON "scanning"."outbox_events"("event_type", "idempotency_key");

-- Foreign Keys
ALTER TABLE "scanning"."scanning_batch_chunks" ADD CONSTRAINT "scanning_batch_chunks_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "scanning"."scanning_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "scanning"."answer_sheets" ADD CONSTRAINT "answer_sheets_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "scanning"."scanning_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "scanning"."manual_review_items" ADD CONSTRAINT "manual_review_items_sheet_id_fkey" FOREIGN KEY ("sheet_id") REFERENCES "scanning"."answer_sheets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Append-only Audit Trigger
CREATE OR REPLACE FUNCTION "scanning".prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_scanning_audit_immutable
BEFORE UPDATE OR DELETE ON "scanning"."audit_logs"
FOR EACH ROW EXECUTE FUNCTION "scanning".prevent_audit_mutation();
