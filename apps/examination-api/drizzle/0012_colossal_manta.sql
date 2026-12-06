CREATE TABLE "scan_operator_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"acknowledged_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scan_quarantine_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"decision" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scan_quarantine_reviews_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "scan_operator_alerts" ADD CONSTRAINT "scan_operator_alerts_batch_id_scan_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."scan_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scan_quarantine_reviews" ADD CONSTRAINT "scan_quarantine_reviews_batch_id_scan_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."scan_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scan_operator_alert_batch_unique" ON "scan_operator_alerts" USING btree ("batch_id");
--> statement-breakpoint
INSERT INTO "scan_operator_alerts" ("batch_id", "status") SELECT "id", 'pending' FROM "scan_batches" WHERE "status" = 'quarantined' ON CONFLICT ("batch_id") DO NOTHING;
