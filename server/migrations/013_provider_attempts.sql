-- Per-account dispatches only. An unknown or interrupted attempt still
-- occupies its daily slot. No provider request or response bodies are stored.
CREATE TABLE provider_attempts (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose varchar(24) NOT NULL,
  model varchar(100) NOT NULL,
  output_limit integer NOT NULL CHECK (output_limit > 0),
  started_at timestamptz NOT NULL,
  lease_until timestamptz NOT NULL CHECK (lease_until > started_at),
  finished_at timestamptz,
  outcome varchar(12) NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending', 'received', 'refused', 'unknown')),
  input_tokens integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  CHECK ((input_tokens IS NULL) = (output_tokens IS NULL)),
  CHECK ((outcome = 'pending') = (finished_at IS NULL))
);
CREATE INDEX provider_attempts_user_time ON provider_attempts (user_id, started_at DESC);
CREATE INDEX provider_attempts_time ON provider_attempts (started_at DESC);
CREATE INDEX provider_attempts_leases ON provider_attempts (user_id, lease_until) WHERE outcome='pending';
