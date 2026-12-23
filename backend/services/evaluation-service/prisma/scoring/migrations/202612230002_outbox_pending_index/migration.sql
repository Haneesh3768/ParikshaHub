CREATE INDEX IF NOT EXISTS idx_scoring_outbox_pending
  ON scoring.outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';
