-- CreateTable
CREATE TABLE "notification"."notification_deliveries" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "provider_id" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "provider_message_id" TEXT,
    "message_body" TEXT NOT NULL,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "dlr_deadline_at" TIMESTAMPTZ,
    "delivered_at" TIMESTAMPTZ,
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notification"."department_webhook_deliveries" (
    "id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "department_code" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload_json" JSONB NOT NULL,
    "last_http_status" INTEGER,
    "last_error" TEXT,
    "delivered_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "department_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notification"."outbox_events" (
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

CREATE TABLE "notification"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_group" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_group")
);

CREATE TABLE "notification"."audit_logs" (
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

-- Core Invariant: Never send the same notification twice on the same channel!
CREATE UNIQUE INDEX "notification_deliveries_idempotency_key_key" ON "notification"."notification_deliveries"("idempotency_key");
CREATE UNIQUE INDEX "notification_deliveries_candidate_id_revision_number_channe_key" ON "notification"."notification_deliveries"("candidate_id", "revision_number", "channel");
CREATE INDEX "notification_deliveries_state_dlr_deadline_at_idx" ON "notification"."notification_deliveries"("state", "dlr_deadline_at");

CREATE UNIQUE INDEX "department_webhook_deliveries_idempotency_key_key" ON "notification"."department_webhook_deliveries"("idempotency_key");
CREATE UNIQUE INDEX "department_webhook_deliveries_revision_number_department_co_key" ON "notification"."department_webhook_deliveries"("revision_number", "department_code");
CREATE INDEX "department_webhook_deliveries_status_next_attempt_at_idx" ON "notification"."department_webhook_deliveries"("status", "next_attempt_at");

CREATE UNIQUE INDEX "outbox_events_event_type_idempotency_key_key" ON "notification"."outbox_events"("event_type", "idempotency_key");

CREATE OR REPLACE FUNCTION "notification".prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_notification_audit_immutable
BEFORE UPDATE OR DELETE ON "notification"."audit_logs"
FOR EACH ROW EXECUTE FUNCTION "notification".prevent_audit_mutation();
