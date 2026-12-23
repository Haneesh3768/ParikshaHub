CREATE INDEX IF NOT EXISTS idx_scanning_outbox_pending
  ON scanning.outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';
