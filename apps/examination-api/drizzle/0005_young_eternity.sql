CREATE TABLE "candidate_photos" (
	"candidate_id" text PRIMARY KEY NOT NULL,
	"object_key" text NOT NULL,
	"checksum" text NOT NULL,
	"version" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admit_card_jobs" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;