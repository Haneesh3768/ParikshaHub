CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam_date" text NOT NULL,
	"input_hash" text NOT NULL,
	"input_snapshot" jsonb NOT NULL,
	"status" text NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allocation_runs_input_hash_unique" UNIQUE("input_hash")
);
--> statement-breakpoint
CREATE TABLE "center_shift_capacities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"center_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"general" integer NOT NULL,
	"ground_only" integer NOT NULL,
	"scribe_only" integer NOT NULL,
	"dual" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exam_applicants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"candidate_id" text NOT NULL,
	"application_time" timestamp with time zone NOT NULL,
	"preferences" jsonb NOT NULL,
	"shift_id" text NOT NULL,
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"requires_scribe" boolean DEFAULT false NOT NULL,
	CONSTRAINT "exam_applicants_candidate_id_unique" UNIQUE("candidate_id")
);
--> statement-breakpoint
CREATE TABLE "seat_allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"center_id" text NOT NULL,
	"shift_id" text NOT NULL,
	"preference_rank" integer NOT NULL,
	"seat_class" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seat_allocations" ADD CONSTRAINT "seat_allocations_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "center_shift_unique" ON "center_shift_capacities" USING btree ("center_id","shift_id");--> statement-breakpoint
CREATE UNIQUE INDEX "run_candidate_unique" ON "seat_allocations" USING btree ("run_id","candidate_id");