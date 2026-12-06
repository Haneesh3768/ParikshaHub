CREATE TABLE "answer_key_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam_code" text NOT NULL,
	"version" integer NOT NULL,
	"answer_key" jsonb NOT NULL,
	"normalization_version" text NOT NULL,
	"scorer_version" text NOT NULL,
	"change_reason" text NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "candidate_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam_code" text NOT NULL,
	"candidate_id" text NOT NULL,
	"answers" jsonb NOT NULL,
	"submission_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "manual_review_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"score_revision_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "score_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"submission_id" uuid NOT NULL,
	"answer_key_version_id" uuid NOT NULL,
	"scorer_version" text NOT NULL,
	"raw_score" integer NOT NULL,
	"max_score" integer NOT NULL,
	"percentage_basis_points" integer NOT NULL,
	"provenance" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "manual_review_items" ADD CONSTRAINT "manual_review_items_score_revision_id_score_revisions_id_fk" FOREIGN KEY ("score_revision_id") REFERENCES "public"."score_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "score_revisions" ADD CONSTRAINT "score_revisions_submission_id_candidate_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."candidate_submissions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "score_revisions" ADD CONSTRAINT "score_revisions_answer_key_version_id_answer_key_versions_id_fk" FOREIGN KEY ("answer_key_version_id") REFERENCES "public"."answer_key_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "answer_key_exam_version_unique" ON "answer_key_versions" USING btree ("exam_code","version");--> statement-breakpoint
CREATE UNIQUE INDEX "submission_exam_candidate_unique" ON "candidate_submissions" USING btree ("exam_code","candidate_id");--> statement-breakpoint
CREATE UNIQUE INDEX "manual_review_revision_reason_unique" ON "manual_review_items" USING btree ("score_revision_id","reason");--> statement-breakpoint
CREATE UNIQUE INDEX "score_submission_key_scorer_unique" ON "score_revisions" USING btree ("submission_id","answer_key_version_id","scorer_version");