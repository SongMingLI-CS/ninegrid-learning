-- The season row serializes attempts. Even an unrewarded review has a receipt.
CREATE TABLE review_receipts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  task_id text NOT NULL,
  review_number integer NOT NULL CHECK (review_number > 0),
  request_hash text NOT NULL,
  confirmed_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL,
  credited_coins bigint NOT NULL CHECK (credited_coins >= 0),
  reward_entry_id uuid REFERENCES reward_ledger(id),
  accepted_revision integer NOT NULL CHECK (accepted_revision > 0),
  PRIMARY KEY (user_id, operation_id),
  UNIQUE (season_id, task_id, review_number),
  CHECK ((credited_coins = 0) = (reward_entry_id IS NULL))
);
