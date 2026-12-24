-- The original submission time belongs to the answer. Retrying the provider
-- replaces only the attempt. Existing evaluations can finish or be reclaimed.
ALTER TABLE challenge_runs
  ADD COLUMN IF NOT EXISTS evaluation_attempt_id uuid,
  ADD COLUMN IF NOT EXISTS evaluation_started_at timestamptz;
