-- Payment Bounded Context Initial Migration (schema: payment)

CREATE TABLE IF NOT EXISTS payment_intents (
  id UUID PRIMARY KEY,
  application_id UUID NOT NULL,
  candidate_id UUID NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('APPLICATION_FEE', 'OBJECTION_FEE')),
  reference_id UUID NOT NULL,
  amount_paise INT NOT NULL CHECK (amount_paise >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'INITIATED' CHECK (
    status IN ('INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED', 'FAILED', 'REFUNDED')
  ),
  idempotency_key TEXT NOT NULL UNIQUE,
  gateway_order_id TEXT UNIQUE,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Financial Invariant: At most one active/completed payment per (purpose, reference_id).
-- Allows clean retry only if an earlier attempt transitioned to FAILED.
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_payment_per_ref
  ON payment_intents (purpose, reference_id)
  WHERE status IN ('INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED');

CREATE INDEX IF NOT EXISTS idx_payment_intents_candidate
  ON payment_intents (candidate_id, created_at);

CREATE INDEX IF NOT EXISTS idx_payment_intents_status
  ON payment_intents (status, updated_at);

CREATE TABLE IF NOT EXISTS payment_transactions (
  id UUID PRIMARY KEY,
  payment_intent_id UUID NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
  gateway_tx_id TEXT UNIQUE,
  event_type TEXT NOT NULL,
  raw_payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_tx_intent
  ON payment_transactions (payment_intent_id, received_at);

CREATE TABLE IF NOT EXISTS refunds (
  id UUID PRIMARY KEY,
  payment_intent_id UUID NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
  reference_id UUID NOT NULL UNIQUE,
  amount_paise INT NOT NULL CHECK (amount_paise > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  idempotency_key TEXT NOT NULL UNIQUE,
  gateway_refund_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  schema_version INT NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  producer TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED')),
  retry_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  CONSTRAINT uq_payment_outbox_idempotency UNIQUE (event_type, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_payment_outbox_pending
  ON outbox_events (status, next_attempt_at, created_at)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID NOT NULL,
  consumer_group TEXT NOT NULL,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  before_digest JSONB,
  after_digest JSONB,
  reason TEXT,
  correlation_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs in schema payment is append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_payment_audit_immutable ON audit_logs;
CREATE TRIGGER trg_payment_audit_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();
