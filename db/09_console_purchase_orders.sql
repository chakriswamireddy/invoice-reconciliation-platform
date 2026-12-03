\c finance_ops
\getenv console_user CONSOLE_DB_USER

BEGIN;

GRANT INSERT, DELETE ON purchase_orders TO :"console_user";
GRANT UPDATE (vendor_id, vendor_name, currency, expected_amount, expected_tax_rate, status)
    ON purchase_orders TO :"console_user";

COMMIT;
