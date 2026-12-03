-- Review console: least-privilege role, source URL, and queue view.
-- Safe to re-run. Applied after 04_payout_guard.sql.

\c finance_ops

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS source_url TEXT;

CREATE INDEX IF NOT EXISTS idx_invoices_updated ON invoices (updated_at DESC);

-- Latest audit state + correction count per invoice, for the review queue.
CREATE OR REPLACE VIEW v_invoice_review_queue AS
SELECT
    i.idempotency_key,
    i.invoice_id,
    i.po_number,
    i.vendor_id,
    i.total_amount,
    i.tax_rate,
    i.confidence_score,
    i.current_state,
    i.extracted_payload,
    i.source_url,
    i.updated_at,
    COALESCE(
        (SELECT a.state FROM invoice_audit_log a
         WHERE a.idempotency_key = i.idempotency_key
         ORDER BY a.audit_id DESC LIMIT 1),
        i.current_state
    ) AS latest_state,
    (SELECT count(*) FROM invoice_review_actions r
     WHERE r.idempotency_key = i.idempotency_key) AS correction_count
FROM invoices i;

\getenv console_user CONSOLE_DB_USER
\getenv console_password CONSOLE_DB_PASSWORD

SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L', :'console_user', :'console_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'console_user')\gexec

GRANT CONNECT ON DATABASE finance_ops TO :"console_user";
GRANT USAGE ON SCHEMA public TO :"console_user";

-- Read access for the queue, invoice detail, PO comparison, audit timeline, payments.
GRANT SELECT ON purchase_orders, invoices, invoice_audit_log, mock_payments,
    invoice_review_actions, v_invoice_review_queue TO :"console_user";

-- The console records corrections and their audit transition.
GRANT INSERT ON invoice_review_actions, invoice_audit_log TO :"console_user";
GRANT USAGE, SELECT ON SEQUENCE invoice_audit_log_audit_id_seq,
    invoice_review_actions_id_seq TO :"console_user";

-- Corrections update the invoice snapshot, but never the audit ledger.
GRANT UPDATE (invoice_id, po_number, vendor_id, total_amount, tax_rate,
    confidence_score, current_state, extracted_payload, source_url, updated_at)
    ON invoices TO :"console_user";

REVOKE CREATE ON SCHEMA public FROM :"console_user";
