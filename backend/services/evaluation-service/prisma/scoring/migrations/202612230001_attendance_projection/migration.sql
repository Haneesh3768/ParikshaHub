CREATE TABLE IF NOT EXISTS scoring.attendance_projections (
  application_id UUID PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('PRESENT', 'ABSENT')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
