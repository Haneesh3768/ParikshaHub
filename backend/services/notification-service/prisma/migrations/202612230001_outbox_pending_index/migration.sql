CREATE INDEX IF NOT EXISTS idx_notification_outbox_pending
  ON notification.outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';
