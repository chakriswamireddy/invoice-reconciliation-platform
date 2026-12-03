-- Serialize claims for a known invoice ID across different idempotency keys.
-- Existing duplicate rows remain readable and can update their state.
\c finance_ops

BEGIN;

CREATE INDEX IF NOT EXISTS idx_invoices_known_invoice_id
    ON invoices (invoice_id) WHERE invoice_id <> 'PENDING_OCR';

CREATE OR REPLACE FUNCTION guard_invoice_id_claim()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.invoice_id = 'PENDING_OCR' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.invoice_id = OLD.invoice_id THEN
        RETURN NEW;
    END IF;

    -- At READ COMMITTED the lookup takes a fresh snapshot after the lock.
    PERFORM pg_advisory_xact_lock(73291, hashtext(NEW.invoice_id));
    IF EXISTS (
        SELECT 1 FROM invoices
        WHERE invoice_id = NEW.invoice_id
          AND idempotency_key <> NEW.idempotency_key
    ) THEN
        IF TG_OP = 'INSERT' THEN
            RETURN NULL;
        END IF;
        RAISE unique_violation USING
            MESSAGE = 'invoice ID is already assigned to another invoice',
            CONSTRAINT = 'invoice_id_claim';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_invoice_id_claim ON invoices;
CREATE TRIGGER guard_invoice_id_claim
    BEFORE INSERT OR UPDATE OF invoice_id ON invoices
    FOR EACH ROW EXECUTE FUNCTION guard_invoice_id_claim();

COMMIT;
