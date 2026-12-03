-- Mock payment ledger so payouts are idempotent on idempotency_key.

\c finance_ops

CREATE TABLE IF NOT EXISTS mock_payments (
    idempotency_key VARCHAR(64) PRIMARY KEY,
    invoice_id      VARCHAR(64),
    amount          NUMERIC(12, 2),
    transaction_id  VARCHAR(128) NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'SETTLED',
    settled_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

\getenv worker_user FINANCE_DB_USER

GRANT SELECT, INSERT, UPDATE ON mock_payments TO :"worker_user";
