CREATE TABLE "candidate_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"event_type" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "candidate_notifications_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "center_cancellations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"parent_run_id" uuid NOT NULL,
	"new_run_id" uuid NOT NULL,
	"center_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "allocation_runs" ADD COLUMN "parent_run_id" uuid;--> statement-breakpoint
ALTER TABLE "allocation_runs" ADD COLUMN "change_reason" text;--> statement-breakpoint
ALTER TABLE "candidate_notifications" ADD CONSTRAINT "candidate_notifications_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "center_cancellations" ADD CONSTRAINT "center_cancellations_parent_run_id_allocation_runs_id_fk" FOREIGN KEY ("parent_run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "center_cancellations" ADD CONSTRAINT "center_cancellations_new_run_id_allocation_runs_id_fk" FOREIGN KEY ("new_run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "center_cancellation_run_center_unique" ON "center_cancellations" USING btree ("parent_run_id","center_id");