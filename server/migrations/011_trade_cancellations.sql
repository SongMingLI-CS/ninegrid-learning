-- A cancelled operation is terminal. Retain it for as long as a client can
-- replay its operation ID. Do not expire these rows independently of receipts.
CREATE TABLE trade_cancellations (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('purchase', 'open', 'sale')),
  cancelled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, operation_id)
);
