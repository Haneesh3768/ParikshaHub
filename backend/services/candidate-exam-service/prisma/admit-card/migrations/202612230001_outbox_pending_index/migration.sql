CREATE INDEX IF NOT EXISTS idx_admit_card_outbox_pending
  ON admit_card.outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';
