ALTER TABLE "notification"."notification_deliveries"
  ADD CONSTRAINT chk_notif_channel CHECK (channel IN ('SMS', 'WHATSAPP')),
  ADD CONSTRAINT chk_notif_state CHECK (
    state IN (
      'PENDING',
      'DISPATCHING',
      'ACCEPTED_AWAITING_DLR',
      'DISPATCH_AMBIGUOUS',
      'DELIVERED',
      'UNKNOWN_SILENT_DROP',
      'FAILED',
      'FAILED_TERMINAL',
      'FALLBACK_TRIGGERED'
    )
  ),
  ADD CONSTRAINT chk_notif_attempts_non_neg CHECK (attempt_count >= 0);

ALTER TABLE "notification"."department_webhook_deliveries"
  ADD CONSTRAINT chk_dept_webhook_status CHECK (
    status IN ('PENDING', 'IN_FLIGHT', 'RETRY_PENDING', 'DELIVERED', 'FAILED_DLQ')
  ),
  ADD CONSTRAINT chk_dept_webhook_attempts_non_neg CHECK (attempt_count >= 0);

CREATE INDEX IF NOT EXISTS idx_notif_deliveries_channel_state
  ON "notification"."notification_deliveries" (channel, state);

CREATE INDEX IF NOT EXISTS idx_notif_audit_occurred
  ON "notification"."audit_logs" (occurred_at DESC);
