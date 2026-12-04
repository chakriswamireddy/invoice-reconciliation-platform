\c finance_ops
\getenv worker_user FINANCE_DB_USER

BEGIN;

CREATE TABLE IF NOT EXISTS invoice_ingest_rate_limits (
    window_start timestamptz NOT NULL,
    source_ip varchar(128) NOT NULL,
    request_count integer NOT NULL CHECK (request_count BETWEEN 1 AND 61),
    PRIMARY KEY (window_start, source_ip)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON invoice_ingest_rate_limits TO :"worker_user";

COMMIT;
