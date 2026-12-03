-- Payout guardrails & reviewer-correction audit trail.
-- Safe to re-run. Constraints use NOT VALID so pre-existing test rows are kept,
-- while every new/updated payout row is still enforced.

\c finance_ops

-- A payout must always have a positive, non-null amount and an invoice reference.
ALTER TABLE mock_payments DROP CONSTRAINT IF EXISTS mock_payments_amount_positive;
ALTER TABLE mock_payments ADD CONSTRAINT mock_payments_amount_positive
    CHECK (amount IS NOT NULL AND amount > 0) NOT VALID;

ALTER TABLE mock_payments DROP CONSTRAINT IF EXISTS mock_payments_invoice_id_present;
ALTER TABLE mock_payments ADD CONSTRAINT mock_payments_invoice_id_present
    CHECK (invoice_id IS NOT NULL AND length(btrim(invoice_id)) > 0) NOT VALID;

ALTER TABLE mock_payments DROP CONSTRAINT IF EXISTS mock_payments_key_present;
ALTER TABLE mock_payments ADD CONSTRAINT mock_payments_key_present
    CHECK (idempotency_key IS NOT NULL AND length(btrim(idempotency_key)) > 0) NOT VALID;

-- An append-only record of reviewer corrections/verifications. A correction creates a new
-- revision plus a reviewer action row; the payout gate only clears a low-confidence hold when
-- the revision has been verified against the source by an authorized reviewer.
CREATE TABLE IF NOT EXISTS invoice_review_actions (
    id              BIGSERIAL PRIMARY KEY,
    idempotency_key VARCHAR(64) NOT NULL,
    invoice_id      VARCHAR(64) NOT NULL,
    action          VARCHAR(32) NOT NULL CHECK (action IN ('correct', 'verify', 'approve', 'reject')),
    reviewer        VARCHAR(128) NOT NULL,
    reason          TEXT,
    before_payload  JSONB,
    after_payload   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_review_invoice  ON invoice_review_actions (invoice_id);
CREATE INDEX IF NOT EXISTS idx_review_key      ON invoice_review_actions (idempotency_key);

\getenv worker_user FINANCE_DB_USER
GRANT SELECT, INSERT ON invoice_review_actions TO :"worker_user";
GRANT USAGE, SELECT ON SEQUENCE invoice_review_actions_id_seq TO :"worker_user";
