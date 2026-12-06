CREATE TABLE "admit_card_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admit_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"center_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"version" integer NOT NULL,
	"object_key" text NOT NULL,
	"qr_token" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admit_cards_qr_token_unique" UNIQUE("qr_token")
);
--> statement-breakpoint
ALTER TABLE "admit_card_jobs" ADD CONSTRAINT "admit_card_jobs_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "admit_card_job_run_candidate_unique" ON "admit_card_jobs" USING btree ("run_id","candidate_id");--> statement-breakpoint
CREATE UNIQUE INDEX "admit_card_run_candidate_version_unique" ON "admit_cards" USING btree ("run_id","candidate_id","version");