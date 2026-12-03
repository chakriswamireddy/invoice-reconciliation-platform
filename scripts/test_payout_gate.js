#!/usr/bin/env node
// Offline regression for the in-workflow Payout Gate.
// Loads the real JS from workflows/03_main_reconciliation.json so the test cannot
// drift from the deployed node. Run: node scripts/test_payout_gate.js
const fs = require('fs');
const path = require('path');

const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'workflows', '03_main_reconciliation.json'), 'utf8'));
const node = wf.nodes.find((n) => n.name === 'Payout Gate');
if (!node) {
  console.error('Payout Gate node not found');
  process.exit(2);
}
const runGate = new Function(
  '__rec',
  `const $ = () => ({ first: () => ({ json: __rec }) });\n${node.parameters.jsCode}`,
);

const base = (overrides = {}) => ({
  idempotency_key: 'inv_test_1',
  extracted: {
    invoice_id: 'INV-1',
    vendor_id: 'ACME',
    po_number: 'PO-100',
    total_amount: 1500,
    tax_rate: 0.08,
    currency: 'USD',
    confidence_score: 0.99,
  },
  po: { po_number: 'PO-100', vendor_id: 'ACME', currency: 'USD', expected_amount: 1500, expected_tax_rate: 0.08, status: 'OPEN' },
  discrepancies: [],
  ...overrides,
});

const cases = {
  'bad PDF (VEN, $0)': base({
    extracted: { invoice_id: 'INV-BAD', vendor_id: 'VEN', po_number: null, total_amount: 0, tax_rate: 0, currency: null, confidence_score: 0.5 },
    po: null,
    discrepancies: ['PO_NOT_FOUND'],
  }),
  'low confidence': base({ extracted: { ...base().extracted, confidence_score: 0.72 } }),
  'low confidence + verified': base({ extracted: { ...base().extracted, confidence_score: 0.72 }, reviewer_verified: true }),
  'low confidence + verified + mismatch': base({
    extracted: { ...base().extracted, total_amount: 9999, confidence_score: 0.72 },
    reviewer_verified: true,
    discrepancies: ['AMOUNT_MISMATCH: expected 1500, got 9999'],
  }),
  'vendor mismatch': base({ extracted: { ...base().extracted, vendor_id: 'EVIL' }, discrepancies: ['VENDOR_MISMATCH: expected ACME, got EVIL'] }),
  'already paid': base({ discrepancies: ['GATEWAY_ALREADY_PAID: paid_amount=1500'] }),
  'good match': base(),
};

let failed = 0;
for (const [name, rec] of Object.entries(cases)) {
  const out = runGate(rec)[0].json;
  const expected = name === 'good match' || name === 'low confidence + verified';
  const ok = out.payout_allowed === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name.padEnd(34)} allowed=${out.payout_allowed} issues=${JSON.stringify(out.payout_issues)}`);
}
if (failed) {
  console.error(`\n${failed} gate case(s) failed`);
  process.exit(1);
}
console.log('\nAll payout gate cases passed.');
