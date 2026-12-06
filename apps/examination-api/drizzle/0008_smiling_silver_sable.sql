CREATE TABLE "result_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam_code" text NOT NULL,
	"revision" integer NOT NULL,
	"answer_key_version_id" uuid NOT NULL,
	"announced_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_read_model" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publication_id" uuid NOT NULL,
	"exam_code" text NOT NULL,
	"candidate_id" text NOT NULL,
	"score_revision_id" uuid NOT NULL,
	"rank" integer NOT NULL,
	"raw_score" integer NOT NULL,
	"normalized_score_basis_points" integer NOT NULL,
	"shift_id" text NOT NULL,
	"answer_key_version_id" uuid NOT NULL,
	"provenance" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "score_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"submission_id" uuid NOT NULL,
	"answer_key_version_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "candidate_submissions" ADD COLUMN "shift_id" text DEFAULT 'shift-unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "candidate_submissions" ADD COLUMN "date_of_birth" text;--> statement-breakpoint
ALTER TABLE "result_publications" ADD CONSTRAINT "result_publications_answer_key_version_id_answer_key_versions_id_fk" FOREIGN KEY ("answer_key_version_id") REFERENCES "public"."answer_key_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_read_model" ADD CONSTRAINT "result_read_model_publication_id_result_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."result_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_read_model" ADD CONSTRAINT "result_read_model_score_revision_id_score_revisions_id_fk" FOREIGN KEY ("score_revision_id") REFERENCES "public"."score_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_read_model" ADD CONSTRAINT "result_read_model_answer_key_version_id_answer_key_versions_id_fk" FOREIGN KEY ("answer_key_version_id") REFERENCES "public"."answer_key_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "score_jobs" ADD CONSTRAINT "score_jobs_submission_id_candidate_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."candidate_submissions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "score_jobs" ADD CONSTRAINT "score_jobs_answer_key_version_id_answer_key_versions_id_fk" FOREIGN KEY ("answer_key_version_id") REFERENCES "public"."answer_key_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "result_publication_exam_revision_unique" ON "result_publications" USING btree ("exam_code","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "result_model_publication_candidate_unique" ON "result_read_model" USING btree ("publication_id","candidate_id");--> statement-breakpoint
CREATE UNIQUE INDEX "result_model_publication_rank_unique" ON "result_read_model" USING btree ("publication_id","rank");--> statement-breakpoint
CREATE UNIQUE INDEX "score_job_submission_key_unique" ON "score_jobs" USING btree ("submission_id","answer_key_version_id");