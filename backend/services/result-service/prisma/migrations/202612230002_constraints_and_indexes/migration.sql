ALTER TABLE "result"."normalisation_rules"
  ADD CONSTRAINT chk_norm_target_std_positive CHECK (target_std > 0);

ALTER TABLE "result"."result_revisions"
  ADD CONSTRAINT chk_result_revision_status CHECK (status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED')),
  ADD CONSTRAINT chk_result_revision_total_non_neg CHECK (total_candidates >= 0);

ALTER TABLE "result"."merit_entries"
  ADD CONSTRAINT chk_merit_rank_positive CHECK (rank > 0);

CREATE UNIQUE INDEX IF NOT EXISTS uq_result_read_model_latest_visible
  ON "result"."result_read_models" (candidate_id)
  WHERE is_latest_visible = TRUE;

CREATE INDEX IF NOT EXISTS idx_result_revisions_status_sched
  ON "result"."result_revisions" (status, scheduled_publish_at);

CREATE INDEX IF NOT EXISTS idx_result_audit_occurred
  ON "result"."audit_logs" (occurred_at DESC);
