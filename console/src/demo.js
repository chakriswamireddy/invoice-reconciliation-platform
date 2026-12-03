const ROLES = ['admin', 'reviewer', 'uploader'];
const updatedAt = new Date().toISOString();
const sample = {
  idempotency_key: 'demo-invoice-1',
  invoice_id: 'DEMO-001',
  po_number: 'PO-DEMO-01',
  vendor_id: 'DEMO-VENDOR',
  total_amount: 125,
  tax_rate: 0.05,
  confidence_score: 0.91,
  current_state: 'flagged',
  latest_state: 'flagged',
  updated_at: updatedAt,
};
const po = {
  po_number: sample.po_number, vendor_id: sample.vendor_id, expected_amount: 120,
  expected_tax_rate: sample.tax_rate, currency: 'USD', status: 'OPEN',
};
const invoices = new Map([[sample.idempotency_key, {
  invoice: sample, po, corrections: [], payment: null,
  audit: [{ audit_id: 1, state: 'flagged', actor: 'Demo reconciliation', created_at: updatedAt }],
}]]);
const pdfs = new Map();

export const demoRoles = ROLES;
export const demoToken = role => ROLES.includes(role) ? `demo:${role}` : '';

function session(role) {
  return { token: demoToken(role), role, username: `demo-${role}`, display_name: `Demo ${role}` };
}

export async function demoFetch(path, options = {}) {
  const url = new URL(path, 'https://demo.invalid');
  const method = options.method || 'GET';
  const headers = new Headers(options.headers);
  const role = ROLES.find(value => headers.get('Authorization') === `Bearer ${demoToken(value)}`);
  const json = (body, status = 200) => Response.json(body, { status });

  if (url.pathname === '/api/demo-login') {
    if (method === 'GET') return json({ roles: ROLES });
    const requested = JSON.parse(options.body).role;
    return ROLES.includes(requested) ? json(session(requested)) : json({ error: 'Unknown demo role' }, 404);
  }
  if (!role) return json({ error: 'Sign in as a demo user' }, 401);
  if (url.pathname === '/api/me') return json(session(role));

  if (url.pathname === '/api/uploads' && method === 'POST') {
    if (role === 'reviewer') return json({ error: 'This role cannot upload invoices' }, 403);
    const file = options.body;
    if ((await file.slice(0, 5).text()) !== '%PDF-') return json({ error: 'Choose a valid PDF' }, 415);
    const key = crypto.randomUUID();
    const invoice = {
      idempotency_key: key,
      invoice_id: headers.get('X-Invoice-Id'),
      vendor_id: headers.get('X-Vendor-Id'),
      current_state: 'received',
      latest_state: 'received',
      updated_at: new Date().toISOString(),
      source_url: `/api/invoices/${key}/source`,
    };
    pdfs.set(key, file);
    invoices.set(key, { invoice, po: null, audit: [], corrections: [], payment: null });
    return json({ status: 'Stored for this demo session', invoice_id: invoice.invoice_id, vendor_id: invoice.vendor_id }, 202);
  }

  if (role === 'uploader') return json({ error: 'This role cannot review invoices' }, 403);
  if (url.pathname === '/api/queue') {
    const state = url.searchParams.get('state');
    return json({ items: Array.from(invoices.values(), ({ invoice }) => invoice)
      .filter(invoice => !state || invoice.latest_state === state) });
  }
  const match = /^\/api\/invoices\/([^/]+)(?:\/(source|corrections))?$/.exec(url.pathname);
  const detail = match && invoices.get(match[1]);
  if (!detail) return json({ error: 'Invoice not found' }, 404);
  if (match[2] === 'source') {
    const file = pdfs.get(match[1]);
    return file ? new Response(file, { headers: { 'Content-Type': 'application/pdf' } })
      : json({ error: 'Source unavailable' }, 404);
  }
  if (match[2] === 'corrections' && method === 'POST') {
    const { fields, reason, reviewer } = JSON.parse(options.body);
    Object.assign(detail.invoice, fields, { updated_at: new Date().toISOString() });
    detail.corrections.unshift({
      id: detail.corrections.length + 1, reviewer: reviewer || 'Demo reviewer', reason,
      created_at: detail.invoice.updated_at, after_payload: fields,
    });
    detail.audit.unshift({ audit_id: detail.audit.length + 1, state: 'corrected', actor: 'Demo reviewer',
      created_at: detail.invoice.updated_at, details: { reason } });
    return json({});
  }
  return json(detail);
}
