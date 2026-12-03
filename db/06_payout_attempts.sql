-- Durable payout attempt log. mock_payments is the settlement ledger; this table
-- records every gateway request outcome so a timed-out caller can recover the
-- result instead of retrying blind. Safe to re-run.

\c finance_ops

CREATE TABLE IF NOT EXISTS payout_attempts (
    id              BIGSERIAL PRIMARY KEY,
    idempotency_key VARCHAR(64) NOT NULL,
    invoice_id      VARCHAR(64),
    amount          NUMERIC(12, 2),
    status          VARCHAR(32) NOT NULL CHECK (
        status IN ('VALIDATED', 'REJECTED', 'SETTLED', 'REPLAY', 'CONFLICT')
    ),
    transaction_id  VARCHAR(128),
    issues          JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payout_attempts_key
    ON payout_attempts (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_payout_attempts_created
    ON payout_attempts (created_at DESC);

\getenv worker_user FINANCE_DB_USER
GRANT SELECT, INSERT ON payout_attempts TO :"worker_user";
GRANT USAGE, SELECT ON SEQUENCE payout_attempts_id_seq TO :"worker_user";

\getenv console_user CONSOLE_DB_USER
GRANT SELECT ON payout_attempts TO :"console_user";
