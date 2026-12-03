-- Finance Ops schema, least-privilege role, and append-only audit ledger.

SELECT 'CREATE DATABASE finance_ops'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'finance_ops')\gexec

\c finance_ops

CREATE TABLE IF NOT EXISTS purchase_orders (
    po_number          VARCHAR(64) PRIMARY KEY,
    vendor_id          VARCHAR(64) NOT NULL,
    vendor_name        VARCHAR(255) NOT NULL,
    currency           VARCHAR(3) NOT NULL DEFAULT 'USD',
    expected_amount    NUMERIC(12, 2) NOT NULL,
    expected_tax_rate  NUMERIC(5, 4) NOT NULL,
    status             VARCHAR(32) NOT NULL DEFAULT 'OPEN',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Snapshot of current invoice state. Non-key financial fields are nullable so the
-- webhook can claim the idempotency key before OCR/LLM extraction completes.
CREATE TABLE IF NOT EXISTS invoices (
    idempotency_key   VARCHAR(64) PRIMARY KEY,
    invoice_id        VARCHAR(64) NOT NULL,
    po_number         VARCHAR(64),
    vendor_id         VARCHAR(64) NOT NULL,
    total_amount      NUMERIC(12, 2),
    tax_rate          NUMERIC(5, 4),
    confidence_score  NUMERIC(4, 3),
    current_state     VARCHAR(32) NOT NULL CHECK (
        current_state IN ('received', 'matched', 'flagged', 'approved', 'rejected', 'paid', 'failed')
    ),
    extracted_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutable, append-only audit ledger.
CREATE TABLE IF NOT EXISTS invoice_audit_log (
    audit_id        BIGSERIAL PRIMARY KEY,
    idempotency_key VARCHAR(64) NOT NULL,
    invoice_id      VARCHAR(64) NOT NULL,
    state           VARCHAR(32) NOT NULL CHECK (
        state IN ('received', 'matched', 'flagged', 'approved', 'rejected', 'paid', 'failed')
    ),
    actor           VARCHAR(128) NOT NULL,
    details         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_idempotency ON invoice_audit_log (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_audit_invoice_id  ON invoice_audit_log (invoice_id);
CREATE INDEX IF NOT EXISTS idx_audit_created_at  ON invoice_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_vendor   ON invoices (vendor_id);
CREATE INDEX IF NOT EXISTS idx_invoices_state    ON invoices (current_state);

-- Least-privilege login role for n8n workflows. Password comes from the
-- FINANCE_DB_PASSWORD container env var so it matches the n8n credential.
\getenv worker_user FINANCE_DB_USER
\getenv worker_password FINANCE_DB_PASSWORD

SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L', :'worker_user', :'worker_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'worker_user')\gexec

GRANT CONNECT ON DATABASE finance_ops TO :"worker_user";
GRANT USAGE ON SCHEMA public TO :"worker_user";

-- Read-only reference data.
GRANT SELECT ON purchase_orders TO :"worker_user";

-- Read/write snapshot only.
GRANT SELECT, INSERT, UPDATE ON invoices TO :"worker_user";

-- APPEND-ONLY ledger: no UPDATE or DELETE granted.
GRANT SELECT, INSERT ON invoice_audit_log TO :"worker_user";
GRANT USAGE, SELECT ON SEQUENCE invoice_audit_log_audit_id_seq TO :"worker_user";

-- Ensure the worker cannot create/alter objects in public.
REVOKE CREATE ON SCHEMA public FROM :"worker_user";
