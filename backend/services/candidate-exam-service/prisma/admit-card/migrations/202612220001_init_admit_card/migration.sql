-- CreateTable
CREATE TABLE "admit_card"."card_candidate_projections" (
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "application_number" TEXT NOT NULL,
    "full_name" TEXT,
    "photo_object_key" TEXT,
    "photo_version" INTEGER NOT NULL DEFAULT 1,
    "centre_id" UUID,
    "centre_code" TEXT,
    "centre_name" TEXT,
    "district_code" TEXT,
    "address" TEXT,
    "shift_code" TEXT,
    "exam_date" TEXT,
    "start_time" TEXT,
    "end_time" TEXT,
    "seat_number" INTEGER,
    "allocation_version" INTEGER NOT NULL DEFAULT 0,
    "is_accessible_seat" BOOLEAN NOT NULL DEFAULT false,
    "allocation_status" TEXT NOT NULL DEFAULT 'UNALLOCATED',
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "card_candidate_projections_pkey" PRIMARY KEY ("application_id")
);

-- CreateTable
CREATE TABLE "admit_card"."admit_card_jobs" (
    "id" UUID NOT NULL,
    "job_mode" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "total_cards" INTEGER NOT NULL,
    "last_processed_index" INTEGER NOT NULL DEFAULT 0,
    "generated_count" INTEGER NOT NULL DEFAULT 0,
    "error_message" TEXT,
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ,

    CONSTRAINT "admit_card_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_card_job_counts" CHECK ("total_cards" >= 0 AND "last_processed_index" >= 0 AND "generated_count" >= 0)
);

-- CreateTable
CREATE TABLE "admit_card"."admit_card_job_items" (
    "job_id" UUID NOT NULL,
    "seq_index" INTEGER NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "target_version" INTEGER NOT NULL,
    "trigger_reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',

    CONSTRAINT "admit_card_job_items_pkey" PRIMARY KEY ("job_id","seq_index")
);

-- CreateTable
CREATE TABLE "admit_card"."admit_cards" (
    "id" UUID NOT NULL,
    "job_id" UUID,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "card_number" TEXT NOT NULL,
    "card_version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'VALID',
    "invalidation_reason" TEXT,
    "replaced_by_card_id" UUID,
    "allocation_version" INTEGER NOT NULL,
    "photo_version" INTEGER NOT NULL,
    "pdf_object_key" TEXT NOT NULL,
    "pdf_sha256" TEXT NOT NULL,
    "qr_token_jti" UUID NOT NULL,
    "qr_signature" TEXT NOT NULL,
    "download_count" INTEGER NOT NULL DEFAULT 0,
    "last_downloaded_at" TIMESTAMPTZ,
    "generated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "invalidated_at" TIMESTAMPTZ,

    CONSTRAINT "admit_cards_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_admit_card_version_positive" CHECK ("card_version" >= 1 AND "photo_version" >= 1 AND "allocation_version" >= 1)
);

-- CreateTable
CREATE TABLE "admit_card"."outbox_events" (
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

-- CreateTable
CREATE TABLE "admit_card"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_group" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_group")
);

-- CreateTable
CREATE TABLE "admit_card"."audit_logs" (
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

-- CreateIndex
CREATE UNIQUE INDEX "card_candidate_projections_candidate_id_key" ON "admit_card"."card_candidate_projections"("candidate_id");
CREATE UNIQUE INDEX "card_candidate_projections_application_number_key" ON "admit_card"."card_candidate_projections"("application_number");
CREATE INDEX "card_candidate_projections_candidate_id_idx" ON "admit_card"."card_candidate_projections"("candidate_id");
CREATE INDEX "card_candidate_projections_centre_id_idx" ON "admit_card"."card_candidate_projections"("centre_id");

CREATE INDEX "admit_card_jobs_status_priority_idx" ON "admit_card"."admit_card_jobs"("status", "priority");
CREATE INDEX "admit_card_job_items_job_id_status_idx" ON "admit_card"."admit_card_job_items"("job_id", "status");

CREATE UNIQUE INDEX "admit_cards_card_number_key" ON "admit_card"."admit_cards"("card_number");
CREATE UNIQUE INDEX "admit_cards_qr_token_jti_key" ON "admit_card"."admit_cards"("qr_token_jti");
CREATE UNIQUE INDEX "admit_cards_application_id_card_version_key" ON "admit_card"."admit_cards"("application_id", "card_version");
CREATE INDEX "admit_cards_candidate_id_status_idx" ON "admit_card"."admit_cards"("candidate_id", "status");
CREATE INDEX "admit_cards_application_id_status_idx" ON "admit_card"."admit_cards"("application_id", "status");

-- Core Invariant: At most ONE VALID admit card per application at any moment
CREATE UNIQUE INDEX "uq_one_valid_card_per_app" ON "admit_card"."admit_cards"("application_id") WHERE ("status" = 'VALID');

CREATE UNIQUE INDEX "outbox_events_event_type_idempotency_key_key" ON "admit_card"."outbox_events"("event_type", "idempotency_key");

-- AddForeignKey
ALTER TABLE "admit_card"."admit_card_job_items" ADD CONSTRAINT "admit_card_job_items_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "admit_card"."admit_card_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "admit_card"."admit_cards" ADD CONSTRAINT "admit_cards_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "admit_card"."admit_card_jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Append-Only Audit Log Protection
CREATE OR REPLACE FUNCTION "admit_card".prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_admit_card_audit_immutable
BEFORE UPDATE OR DELETE ON "admit_card"."audit_logs"
FOR EACH ROW EXECUTE FUNCTION "admit_card".prevent_audit_mutation();
