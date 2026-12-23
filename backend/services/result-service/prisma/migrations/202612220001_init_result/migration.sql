-- CreateTable
CREATE TABLE "result"."normalisation_rules" (
    "id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'Z_SCORE_SHIFT',
    "target_mean" DOUBLE PRECISION NOT NULL DEFAULT 50,
    "target_std" DOUBLE PRECISION NOT NULL DEFAULT 10,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "normalisation_rules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "result"."shift_reconciliation_gates" (
    "shift_code" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING_CUTOFF',
    "finalized_at" TIMESTAMPTZ,

    CONSTRAINT "shift_reconciliation_gates_pkey" PRIMARY KEY ("shift_code")
);

CREATE TABLE "result"."result_revisions" (
    "id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "normalisation_rule_id" UUID NOT NULL,
    "normalisation_ver" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "scheduled_publish_at" TIMESTAMPTZ,
    "published_at" TIMESTAMPTZ,
    "merit_hash" TEXT,
    "shift_stats_json" JSONB NOT NULL DEFAULT '{}',
    "total_candidates" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "result_revisions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "result"."score_history_snapshots" (
    "id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "application_no" TEXT NOT NULL,
    "shift_code" TEXT NOT NULL,
    "department_code" TEXT NOT NULL DEFAULT 'DEPT-01',
    "raw_score" DECIMAL(6,2) NOT NULL,
    "incorrect_count" INTEGER NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "submitted_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "score_history_snapshots_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "result"."merit_entries" (
    "revision_id" UUID NOT NULL,
    "rank" INTEGER NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "application_no" TEXT NOT NULL,
    "shift_code" TEXT NOT NULL,
    "department_code" TEXT NOT NULL,
    "raw_score" DECIMAL(6,2) NOT NULL,
    "normalised_score" DECIMAL(8,4) NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "normalisation_ver" INTEGER NOT NULL,

    CONSTRAINT "merit_entries_pkey" PRIMARY KEY ("revision_id","rank")
);

CREATE TABLE "result"."result_read_models" (
    "application_id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "candidate_id" UUID NOT NULL,
    "application_no" TEXT NOT NULL,
    "shift_code" TEXT NOT NULL,
    "department_code" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "raw_score" DECIMAL(6,2) NOT NULL,
    "normalised_score" DECIMAL(8,4) NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "normalisation_ver" INTEGER NOT NULL,
    "is_latest_visible" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "result_read_models_pkey" PRIMARY KEY ("revision_id","application_id")
);

CREATE TABLE "result"."outbox_events" (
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

CREATE TABLE "result"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_group" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_group")
);

CREATE TABLE "result"."audit_logs" (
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

CREATE UNIQUE INDEX "normalisation_rules_version_key" ON "result"."normalisation_rules"("version");
CREATE UNIQUE INDEX "result_revisions_revision_number_key" ON "result"."result_revisions"("revision_number");
CREATE UNIQUE INDEX "score_history_snapshots_revision_id_application_id_key" ON "result"."score_history_snapshots"("revision_id", "application_id");
CREATE UNIQUE INDEX "merit_entries_revision_id_application_id_key" ON "result"."merit_entries"("revision_id", "application_id");
CREATE INDEX "result_read_models_candidate_id_is_latest_visible_idx" ON "result"."result_read_models"("candidate_id", "is_latest_visible");
CREATE UNIQUE INDEX "outbox_events_event_type_idempotency_key_key" ON "result"."outbox_events"("event_type", "idempotency_key");

ALTER TABLE "result"."result_revisions" ADD CONSTRAINT "result_revisions_normalisation_rule_id_fkey" FOREIGN KEY ("normalisation_rule_id") REFERENCES "result"."normalisation_rules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "result"."score_history_snapshots" ADD CONSTRAINT "score_history_snapshots_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "result"."result_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "result"."merit_entries" ADD CONSTRAINT "merit_entries_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "result"."result_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "result"."result_read_models" ADD CONSTRAINT "result_read_models_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "result"."result_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION "result".prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_result_audit_immutable
BEFORE UPDATE OR DELETE ON "result"."audit_logs"
FOR EACH ROW EXECUTE FUNCTION "result".prevent_audit_mutation();
