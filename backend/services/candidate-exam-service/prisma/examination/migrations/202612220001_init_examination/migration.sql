-- Examination Bounded Context Initial Migration (schema: examination)

CREATE TABLE IF NOT EXISTS districts (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  region_order INT NOT NULL,
  adjacency_order JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS exam_centres (
  id UUID PRIMARY KEY,
  centre_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  district_code TEXT NOT NULL REFERENCES districts(code),
  address TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CANCELLED')),
  cancelled_reason TEXT,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_exam_centres_district_active
  ON exam_centres (district_code, is_active);

CREATE TABLE IF NOT EXISTS exam_shifts (
  id UUID PRIMARY KEY,
  shift_code TEXT NOT NULL UNIQUE,
  exam_date DATE NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  shift_order INT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS centre_shift_capacities (
  id UUID PRIMARY KEY,
  centre_id UUID NOT NULL REFERENCES exam_centres(id) ON DELETE CASCADE,
  shift_id UUID NOT NULL REFERENCES exam_shifts(id) ON DELETE CASCADE,
  total_capacity INT NOT NULL CHECK (total_capacity >= 0),
  accessible_capacity INT NOT NULL CHECK (accessible_capacity >= 0 AND accessible_capacity <= total_capacity),
  allocated_general INT NOT NULL DEFAULT 0 CHECK (allocated_general >= 0),
  allocated_accessible INT NOT NULL DEFAULT 0 CHECK (
    allocated_accessible >= 0
    AND allocated_accessible <= accessible_capacity
    AND allocated_general + allocated_accessible <= total_capacity
  ),
  CONSTRAINT uq_centre_shift UNIQUE (centre_id, shift_id)
);

CREATE TABLE IF NOT EXISTS eligible_candidates (
  application_id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL UNIQUE,
  application_number TEXT NOT NULL UNIQUE,
  district_preferences JSONB NOT NULL,
  ground_floor_required BOOLEAN NOT NULL DEFAULT FALSE,
  scribe_extra_time_required BOOLEAN NOT NULL DEFAULT FALSE,
  submitted_at TIMESTAMPTZ NOT NULL,
  is_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_eligible_candidates_sort
  ON eligible_candidates (is_eligible, submitted_at ASC, application_number ASC, application_id ASC);

CREATE TABLE IF NOT EXISTS allocation_input_snapshots (
  id UUID PRIMARY KEY,
  run_mode TEXT NOT NULL CHECK (run_mode IN ('FULL_INITIAL', 'INCREMENTAL_REALLOCATION')),
  snapshot_hash TEXT NOT NULL UNIQUE,
  eligible_candidate_count INT NOT NULL CHECK (eligible_candidate_count >= 0),
  capacity_summary JSONB NOT NULL,
  frozen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS allocation_snapshot_items (
  snapshot_id UUID NOT NULL REFERENCES allocation_input_snapshots(id) ON DELETE CASCADE,
  seq_index INT NOT NULL CHECK (seq_index >= 0),
  application_id UUID NOT NULL,
  candidate_id UUID NOT NULL,
  application_number TEXT NOT NULL,
  district_preferences JSONB NOT NULL,
  requires_accessible BOOLEAN NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL,
  allocation_version INT NOT NULL DEFAULT 1,
  PRIMARY KEY (snapshot_id, seq_index)
);

CREATE TABLE IF NOT EXISTS allocation_runs (
  id UUID PRIMARY KEY,
  snapshot_id UUID NOT NULL REFERENCES allocation_input_snapshots(id),
  run_mode TEXT NOT NULL CHECK (run_mode IN ('FULL_INITIAL', 'INCREMENTAL_REALLOCATION')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'VALIDATING', 'COMPLETED', 'FAILED')),
  total_candidates INT NOT NULL CHECK (total_candidates >= 0),
  last_processed_index INT NOT NULL DEFAULT 0 CHECK (last_processed_index >= 0),
  last_application_id UUID,
  output_result_hash TEXT,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  validated_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS allocations (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES allocation_runs(id),
  application_id UUID NOT NULL,
  candidate_id UUID NOT NULL,
  centre_id UUID NOT NULL REFERENCES exam_centres(id),
  shift_id UUID NOT NULL REFERENCES exam_shifts(id),
  seat_number INT NOT NULL CHECK (seat_number > 0),
  allocation_version INT NOT NULL DEFAULT 1,
  is_accessible_seat BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN (
      'ACTIVE',
      'REALLOCATION_REQUIRED',
      'REALLOCATED_SUPERSEDED',
      'SUSPENDED_CAPACITY_SHORTFALL',
      'CANCELLED'
    )
  ),
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_alloc_app_version UNIQUE (application_id, allocation_version)
);

-- Non-Negotiable Allocation Invariants:
-- 1. Every candidate/application holds at most ONE active allocated seat.
CREATE UNIQUE INDEX IF NOT EXISTS uq_one_active_allocation_per_app
  ON allocations (application_id)
  WHERE status = 'ACTIVE';

-- 2. No two active candidates can hold the same seat in a (centre, shift).
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_seat_per_centre_shift
  ON allocations (centre_id, shift_id, seat_number)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_allocations_candidate_status
  ON allocations (candidate_id, status);

CREATE INDEX IF NOT EXISTS idx_allocations_centre_shift_status
  ON allocations (centre_id, shift_id, status);

CREATE TABLE IF NOT EXISTS capacity_exceptions (
  id UUID PRIMARY KEY,
  cancelled_centre_id UUID NOT NULL REFERENCES exam_centres(id),
  affected_total INT NOT NULL CHECK (affected_total >= 0),
  affected_accessible INT NOT NULL CHECK (affected_accessible >= 0),
  available_total INT NOT NULL CHECK (available_total >= 0),
  available_accessible INT NOT NULL CHECK (available_accessible >= 0),
  shortfall_total INT NOT NULL CHECK (shortfall_total >= 0),
  shortfall_accessible INT NOT NULL CHECK (shortfall_accessible >= 0),
  resolution_status TEXT NOT NULL DEFAULT 'OPEN' CHECK (resolution_status IN ('OPEN', 'RESOLVED')),
  details JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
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
  CONSTRAINT uq_examination_outbox_idempotency UNIQUE (event_type, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_examination_outbox_pending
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
  RAISE EXCEPTION 'audit_logs in schema examination is append-only; % is prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_examination_audit_immutable ON audit_logs;
CREATE TRIGGER trg_examination_audit_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();

