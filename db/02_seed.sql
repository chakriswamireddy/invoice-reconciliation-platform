-- Sample purchase orders used by the verification suite.

\c finance_ops

INSERT INTO purchase_orders (po_number, vendor_id, vendor_name, currency, expected_amount, expected_tax_rate, status)
VALUES
    ('PO-2026-1001', 'VEND-01', 'Acme Cloud Services',  'USD',  2500.00, 0.1800, 'OPEN'),
    ('PO-2026-1002', 'VEND-02', 'Global Logistics Ltd', 'USD', 14500.00, 0.0500, 'OPEN'),
    ('PO-2026-1003', 'VEND-03', 'Apex Hardware Corp',   'USD',   800.00, 0.1200, 'OPEN')
ON CONFLICT (po_number) DO NOTHING;
