\c finance_ops
\getenv console_user CONSOLE_DB_USER

BEGIN;

CREATE TABLE IF NOT EXISTS console_uploads (
    filename text PRIMARY KEY,
    pdf bytea NOT NULL
);

GRANT SELECT, INSERT, DELETE ON console_uploads TO :"console_user";

COMMIT;
