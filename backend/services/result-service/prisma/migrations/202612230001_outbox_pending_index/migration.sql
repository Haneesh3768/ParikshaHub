CREATE INDEX IF NOT EXISTS idx_result_outbox_pending
  ON result.outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';
