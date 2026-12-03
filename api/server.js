'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = Number(process.env.CONSOLE_PORT || process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL ||
  `postgres://${encodeURIComponent(process.env.CONSOLE_DB_USER || 'console_api')}:${encodeURIComponent(process.env.CONSOLE_DB_PASSWORD || '')}@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}/finance_ops`;
const N8N_BASE = `http://${process.env.N8N_HOSTPORT || 'n8n:5678'}`;
const N8N_REVIEW_WEBHOOK = process.env.N8N_REVIEW_WEBHOOK || `${N8N_BASE}/webhook/review/settle`;
const N8N_INGEST_WEBHOOK = process.env.N8N_INGEST_WEBHOOK || `${N8N_BASE}/webhook/invoices/ingest`;
const WEBHOOK_SECRET = process.env.INGEST_WEBHOOK_SECRET || '';
const CONSOLE_ORIGINS = new Set((process.env.CONSOLE_ALLOWED_ORIGINS || '')
  .split(',').map(origin => origin.trim().replace(/\/+$/, '')).filter(Boolean));
const IS_RENDER = process.env.RENDER === 'true';
const N8N_SOURCE_BASE = process.env.N8N_SOURCE_BASE || 'http://n8n:8099';
const SOURCE_ALLOWED_HOSTS = (process.env.SOURCE_ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'benchmarks', 'fixtures', 'uploads');
const SOURCE_SIGNING_KEY = process.env.SOURCE_SIGNING_KEY || '';
const STORE_UPLOADS_IN_POSTGRES = process.env.UPLOAD_STORAGE === 'postgres';
const PUBLIC_SOURCE_BASE = (process.env.PUBLIC_SOURCE_BASE || process.env.RENDER_EXTERNAL_URL || 'http://fixtures:8099').replace(/\/+$/, '');
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 20 * 1024 * 1024);

if (STORE_UPLOADS_IN_POSTGRES && !SOURCE_SIGNING_KEY) {
  throw new Error('SOURCE_SIGNING_KEY is required for Postgres upload storage');
}

const USER_DEFINITIONS = [
  {
    username: process.env.CONSOLE_ADMIN_USER || 'admin',
    password: process.env.CONSOLE_ADMIN_PASSWORD || (IS_RENDER ? '' : 'admin123'),
    role: 'admin',
    display_name: 'Administrator',
    token: process.env.CONSOLE_ADMIN_TOKEN || crypto.randomBytes(24).toString('hex'),
  },
  {
    username: process.env.CONSOLE_REVIEWER_USER || 'reviewer',
    password: process.env.CONSOLE_REVIEWER_PASSWORD || (IS_RENDER ? '' : 'reviewer123'),
    role: 'reviewer',
    display_name: 'Reviewer',
    token: process.env.CONSOLE_REVIEWER_TOKEN || crypto.randomBytes(24).toString('hex'),
  },
  {
    username: process.env.CONSOLE_UPLOADER_USER || 'uploader',
    password: process.env.CONSOLE_UPLOADER_PASSWORD || (IS_RENDER ? '' : 'uploader123'),
    role: 'uploader',
    display_name: 'Invoice Intake',
    token: process.env.CONSOLE_UPLOADER_TOKEN || crypto.randomBytes(24).toString('hex'),
  },
];

const USERS = new Map();
const USERS_BY_TOKEN = new Map();
const TOKEN_ROLES = new Map();
for (const user of USER_DEFINITIONS) {
  if (!user.username || !user.password) continue;
  USERS.set(user.username.toLowerCase(), user);
  USERS_BY_TOKEN.set(user.token, user);
  TOKEN_ROLES.set(user.token, user.role);
}
const DEMO_USERS = !IS_RENDER && process.env.CONSOLE_DEMO_LOGIN === 'true'
  ? new Map(Array.from(USERS.values(), user => [user.role, user]))
  : new Map();

function sendSession(res, user) {
  res.set('Cache-Control', 'no-store');
  return res.json({
    token: user.token,
    username: user.username,
    role: user.role,
    display_name: user.display_name,
  });
}

const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
pool.on('error', (err) => console.error('[pg] idle client error', err.message));

const app = express();
app.disable('x-powered-by');
app.use('/api', (req, res, next) => {
  res.vary('Origin');
  const origin = req.get('Origin');
  if (!origin) return next();
  const sameOrigin = origin === `${req.protocol}://${req.get('host')}`;
  if (!sameOrigin && !CONSOLE_ORIGINS.has(origin)) {
    return res.status(403).json({ error: 'origin_not_allowed' });
  }
  res.set('Access-Control-Allow-Origin', origin);
  if (req.method !== 'OPTIONS') return next();
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Vendor-Id, X-Invoice-Id');
  return res.sendStatus(204);
});
app.use(express.json({ limit: '1mb' }));

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sessionFor(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const user = USERS_BY_TOKEN.get(token);
  return user ? { token, user } : null;
}

function roleFor(req) {
  const session = sessionFor(req);
  return session ? session.user.role : null;
}

function auth(...allowed) {
  return (req, res, next) => {
    const session = sessionFor(req);
    if (!session) return res.status(401).json({ error: 'unauthorized' });
    const { role } = session.user;
    if (allowed.length && !allowed.includes(role)) return res.status(403).json({ error: 'forbidden', role });
    req.role = role;
    req.user = session.user;
    next();
  };
}

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function signSource(filename) {
  return crypto.createHmac('sha256', SOURCE_SIGNING_KEY).update(filename).digest('hex');
}

async function serveSignedSource(filename, signature, res, next) {
  if (!SOURCE_SIGNING_KEY || !/^[0-9a-f-]{36}\.pdf$/.test(filename)
      || typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)
      || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(signSource(filename)))) {
    return res.status(404).json({ error: 'source_not_available' });
  }
  res.set('Cache-Control', 'private, no-store');
  if (STORE_UPLOADS_IN_POSTGRES) {
    const { rows } = await pool.query('SELECT pdf FROM console_uploads WHERE filename = $1', [filename]);
    if (rows.length) return res.type('application/pdf').send(rows[0].pdf);
  }
  return res.sendFile(filename, { root: UPLOAD_DIR, cacheControl: false }, err => {
    if (err?.status === 404) return res.status(404).json({ error: 'source_not_available' });
    if (err) next(err);
  });
}

app.get('/api/upload-sources/:filename', asyncRoute((req, res, next) =>
  serveSignedSource(req.params.filename, req.query.signature, res, next)));

function cleanFields(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const text = (v, max = 128) => (typeof v === 'string' ? v.trim().slice(0, max) : v === null ? null : undefined);
  for (const key of ['invoice_id', 'po_number', 'vendor_id']) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      const v = text(input[key]);
      out[key] = v && v.length ? v : null;
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'total_amount')) {
    if (input.total_amount === null || input.total_amount === '') out.total_amount = null;
    else {
      const n = Number(input.total_amount);
      if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, 'total_amount must be a positive number');
      out.total_amount = Math.round(n * 100) / 100;
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'tax_rate')) {
    if (input.tax_rate === null || input.tax_rate === '') out.tax_rate = null;
    else {
      const n = Number(input.tax_rate);
      if (!Number.isFinite(n) || n < 0 || n > 1) throw new HttpError(400, 'tax_rate must be a decimal between 0 and 1');
      out.tax_rate = n;
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'confidence_score')) {
    if (input.confidence_score === null || input.confidence_score === '') out.confidence_score = null;
    else {
      const n = Number(input.confidence_score);
      if (!Number.isFinite(n) || n < 0 || n > 1) throw new HttpError(400, 'confidence_score must be between 0 and 1');
      out.confidence_score = n;
    }
  }
  return out;
}

async function callSettlement(idempotencyKey) {
  if (!N8N_REVIEW_WEBHOOK || !WEBHOOK_SECRET) return { configured: false };
  try {
    const response = await fetch(N8N_REVIEW_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': WEBHOOK_SECRET },
      body: JSON.stringify({ idempotency_key: idempotencyKey }),
      signal: AbortSignal.timeout(45_000),
    });
    const raw = await response.text();
    let body;
    try { body = JSON.parse(raw); } catch { body = raw; }
    return { configured: true, status: response.status, body };
  } catch (err) {
    return { configured: true, status: 0, error: String(err && err.message ? err.message : err) };
  }
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  const { rows } = await pool.query('SELECT NOW() AS now');
  if (STORE_UPLOADS_IN_POSTGRES) await pool.query('SELECT pdf FROM console_uploads LIMIT 0');
  res.json({ ok: true, now: rows[0].now, has_db: true, settlement_configured: Boolean(WEBHOOK_SECRET && N8N_REVIEW_WEBHOOK) });
}));

app.post('/api/login', (req, res) => {
  const username = String((req.body && req.body.username) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const user = USERS.get(username);
  if (!user || user.password !== password) {
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  return sendSession(res, user);
});

app.get('/api/demo-login', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ roles: [...DEMO_USERS.keys()] });
});

app.post('/api/demo-login', (req, res) => {
  const user = DEMO_USERS.get(req.body?.role);
  if (!user) return res.status(404).json({ error: 'demo_role_unavailable' });
  return sendSession(res, user);
});

app.get('/api/me', auth(), (req, res) => res.json({
  role: req.role,
  username: req.user.username,
  display_name: req.user.display_name,
}));

function purchaseOrderFields(body) {
  function requiredText(key, max) {
    const value = typeof body?.[key] === 'string' ? body[key].trim() : '';
    if (!value || value.length > max) throw new HttpError(400, `${key} must contain 1–${max} characters`);
    return value;
  }

  const vendorId = requiredText('vendor_id', 64);
  const vendorName = requiredText('vendor_name', 255);
  const currency = requiredText('currency', 3).toUpperCase();
  const amount = requiredText('expected_amount', 13);
  const taxRate = requiredText('expected_tax_rate', 6);
  const status = requiredText('status', 32).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new HttpError(400, 'Currency must be a three-letter code');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(amount)) throw new HttpError(400, 'Enter a nonnegative amount with up to two decimal places');
  if (!/^(0(\.\d{1,4})?|1(\.0{1,4})?)$/.test(taxRate)) throw new HttpError(400, 'Enter a tax rate from 0 to 1 with up to four decimal places');
  if (!/^[A-Z][A-Z0-9_]*$/.test(status)) throw new HttpError(400, 'Enter a purchase order status');
  return [vendorId, vendorName, currency, amount, taxRate, status];
}

app.get('/api/purchase-orders', auth('admin'), asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT po.*, EXISTS (SELECT 1 FROM invoices WHERE po_number = po.po_number) AS in_use
     FROM purchase_orders po ORDER BY po.po_number`,
  );
  res.json({ items: rows });
}));

app.post('/api/purchase-orders', auth('admin'), asyncRoute(async (req, res) => {
  const poNumber = typeof req.body?.po_number === 'string' ? req.body.po_number.trim() : '';
  if (!poNumber || poNumber.length > 64 || /[/\\\x00-\x1F]/.test(poNumber)) {
    throw new HttpError(400, 'Enter a purchase order number of up to 64 characters without slashes');
  }
  const { rows } = await pool.query(
    `INSERT INTO purchase_orders
       (po_number, vendor_id, vendor_name, currency, expected_amount, expected_tax_rate, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (po_number) DO NOTHING RETURNING *`,
    [poNumber, ...purchaseOrderFields(req.body)],
  );
  if (!rows.length) throw new HttpError(409, 'That purchase order number already exists');
  res.status(201).json(rows[0]);
}));

app.put('/api/purchase-orders/:number', auth('admin'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE purchase_orders SET vendor_id = $2, vendor_name = $3, currency = $4,
       expected_amount = $5, expected_tax_rate = $6, status = $7
     WHERE po_number = $1 RETURNING *`,
    [req.params.number, ...purchaseOrderFields(req.body)],
  );
  if (!rows.length) throw new HttpError(404, 'Purchase order not found');
  res.json(rows[0]);
}));

app.delete('/api/purchase-orders/:number', auth('admin'), asyncRoute(async (req, res) => {
  const { rowCount } = await pool.query(
    `DELETE FROM purchase_orders po WHERE po_number = $1
       AND NOT EXISTS (SELECT 1 FROM invoices WHERE po_number = po.po_number)`,
    [req.params.number],
  );
  if (!rowCount) {
    const existing = await pool.query('SELECT 1 FROM purchase_orders WHERE po_number = $1', [req.params.number]);
    if (existing.rowCount) throw new HttpError(409, 'This purchase order is linked to invoices. Change its status to close it.');
    throw new HttpError(404, 'Purchase order not found');
  }
  res.sendStatus(204);
}));

app.post(
  '/api/uploads',
  auth('uploader', 'admin'),
  express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: MAX_UPLOAD_BYTES }),
  asyncRoute(async (req, res) => {
    const vendorId = String(req.get('x-vendor-id') || req.query.vendor_id || '').trim();
    const invoiceId = String(req.get('x-invoice-id') || req.query.invoice_id || '').trim();
    if (!vendorId) throw new HttpError(400, 'vendor_id is required');
    if (!invoiceId) throw new HttpError(400, 'invoice_id is required');

    const file = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!file.length) throw new HttpError(400, 'a PDF file is required');
    if (file.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new HttpError(415, 'uploaded file is not a valid PDF');
    }

    const safeInvoiceId = invoiceId.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'invoice';
    const fileId = crypto.randomUUID();
    const filename = SOURCE_SIGNING_KEY ? `${fileId}.pdf` : `${Date.now()}-${fileId}-${safeInvoiceId}.pdf`;
    if (STORE_UPLOADS_IN_POSTGRES) {
      await pool.query('INSERT INTO console_uploads (filename, pdf) VALUES ($1, $2)', [filename, file]);
    } else {
      await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
      await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), file, { flag: 'wx' });
    }
    const fileUrl = SOURCE_SIGNING_KEY
      ? `${PUBLIC_SOURCE_BASE}/api/upload-sources/${filename}?signature=${signSource(filename)}`
      : `${PUBLIC_SOURCE_BASE}/uploads/${encodeURIComponent(filename)}`;

    let upstream;
    try {
      upstream = await fetch(N8N_INGEST_WEBHOOK, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(WEBHOOK_SECRET ? { 'X-Webhook-Secret': WEBHOOK_SECRET } : {}),
        },
        body: JSON.stringify({ vendor_id: vendorId, invoice_id: invoiceId, file_url: fileUrl }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      // n8n may have accepted the job even if the acknowledgement was lost.
      throw new HttpError(502, `ingest webhook unreachable: ${String(err.message || err)}`);
    }

    const raw = await upstream.text();
    let ingestBody;
    try { ingestBody = raw ? JSON.parse(raw) : null; } catch { ingestBody = raw; }
    if (!upstream.ok) {
      if (STORE_UPLOADS_IN_POSTGRES) {
        await pool.query('DELETE FROM console_uploads WHERE filename = $1', [filename]);
      } else {
        await fs.promises.rm(path.join(UPLOAD_DIR, filename), { force: true });
      }
      return res.status(upstream.status).json({
        error: 'ingest_rejected',
        ingest_status: upstream.status,
        ingest: ingestBody,
      });
    }

    res.status(202).json({
      status: (ingestBody && ingestBody.status) || 'accepted',
      vendor_id: vendorId,
      invoice_id: invoiceId,
      filename,
      file_url: fileUrl,
      ingest_status: upstream.status,
      ingest: ingestBody,
    });
  }),
);

app.get('/api/queue', auth('reviewer', 'admin'), asyncRoute(async (req, res) => {
  const state = String(req.query.state || '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
  const { rows } = await pool.query(
    `SELECT idempotency_key, invoice_id, po_number, vendor_id, total_amount, tax_rate,
            confidence_score, current_state, latest_state, correction_count, source_url, updated_at
       FROM v_invoice_review_queue
      WHERE ($1 = '' OR latest_state = $1 OR current_state = $1)
      ORDER BY updated_at DESC
      LIMIT $2`,
    [state, limit],
  );
  res.json({ items: rows });
}));

app.get('/api/invoices/:key', auth('reviewer', 'admin'), asyncRoute(async (req, res) => {
  const key = String(req.params.key || '');
  const invoiceResult = await pool.query('SELECT * FROM invoices WHERE idempotency_key = $1', [key]);
  const invoice = invoiceResult.rows[0];
  if (!invoice) return res.status(404).json({ error: 'invoice_not_found' });

  const [po, audit, corrections, payment] = await Promise.all([
    invoice.po_number
      ? pool.query('SELECT * FROM purchase_orders WHERE po_number = $1', [invoice.po_number])
      : Promise.resolve({ rows: [] }),
    pool.query('SELECT audit_id, state, actor, details, created_at FROM invoice_audit_log WHERE idempotency_key = $1 ORDER BY audit_id', [key]),
    pool.query('SELECT id, action, reviewer, reason, before_payload, after_payload, created_at FROM invoice_review_actions WHERE idempotency_key = $1 ORDER BY id', [key]),
    pool.query('SELECT invoice_id, amount, transaction_id, status, settled_at FROM mock_payments WHERE idempotency_key = $1 OR invoice_id = $2 ORDER BY settled_at DESC LIMIT 1', [key, invoice.invoice_id]),
  ]);

  res.json({
    invoice,
    po: po.rows[0] || null,
    audit: audit.rows,
    corrections: corrections.rows,
    payment: payment.rows[0] || null,
  });
}));

app.get('/api/invoices/:key/source', auth('reviewer', 'admin'), asyncRoute(async (req, res, next) => {
  const { rows } = await pool.query('SELECT source_url FROM invoices WHERE idempotency_key = $1', [req.params.key]);
  if (!rows[0] || !rows[0].source_url) return res.status(404).json({ error: 'source_not_available' });
  let url;
  try { url = new URL(rows[0].source_url); } catch { return res.status(400).json({ error: 'invalid_source_url' }); }

  const signedPath = /^\/api\/upload-sources\/([^/]+)$/.exec(url.pathname);
  if (SOURCE_SIGNING_KEY && signedPath && url.origin === new URL(PUBLIC_SOURCE_BASE).origin) {
    return serveSignedSource(signedPath[1], url.searchParams.get('signature'), res, next);
  }

  const localHosts = ['localhost', '127.0.0.1', '::1'];
  if (!localHosts.includes(url.hostname) && !SOURCE_ALLOWED_HOSTS.includes(url.hostname)) {
    return res.status(400).json({ error: 'source_host_not_allowed', host: url.hostname });
  }
  if (localHosts.includes(url.hostname)) {
    const base = new URL(N8N_SOURCE_BASE);
    url = new URL(url.pathname + url.search, base);
  }

  let upstream;
  try {
    upstream = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
  } catch (err) {
    return res.status(502).json({ error: 'source_fetch_failed', detail: String(err.message || err) });
  }
  if (!upstream.ok) return res.status(502).json({ error: 'source_upstream_error', status: upstream.status });
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.send(Buffer.from(await upstream.arrayBuffer()));
}));

app.post('/api/invoices/:key/corrections', auth('reviewer', 'admin'), asyncRoute(async (req, res) => {
  const key = String(req.params.key || '');
  const fields = cleanFields(req.body && req.body.fields);
  const reason = String((req.body && req.body.reason) || '').trim();
  const reviewer = String((req.body && req.body.reviewer) || `console:${req.role}`).trim().slice(0, 128) || `console:${req.role}`;
  if (!Object.keys(fields).length) throw new HttpError(400, 'at least one editable field is required');
  if (reason.length < 3) throw new HttpError(400, 'a correction reason is required');

  const client = await pool.connect();
  let correction;
  let invoice;
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM invoices WHERE idempotency_key = $1 FOR UPDATE', [key]);
    invoice = current.rows[0];
    if (!invoice) throw new HttpError(404, 'invoice_not_found');
    if (invoice.current_state === 'paid') throw new HttpError(409, 'invoice_already_paid');

    const before = invoice.extracted_payload || {};
    const merged = { ...before, ...fields };
    const next = {
      invoice_id: merged.invoice_id || invoice.invoice_id,
      po_number: merged.po_number ?? invoice.po_number,
      vendor_id: merged.vendor_id || invoice.vendor_id,
      total_amount: merged.total_amount ?? invoice.total_amount,
      tax_rate: merged.tax_rate ?? invoice.tax_rate,
      confidence_score: merged.confidence_score ?? invoice.confidence_score,
    };

    const inserted = await client.query(
      `INSERT INTO invoice_review_actions
         (idempotency_key, invoice_id, action, reviewer, reason, before_payload, after_payload)
       VALUES ($1, $2, 'correct', $3, $4, $5::jsonb, $6::jsonb)
       RETURNING id, created_at`,
      [key, next.invoice_id, reviewer, reason, JSON.stringify(before), JSON.stringify(merged)],
    );
    correction = inserted.rows[0];

    await client.query(
      `UPDATE invoices
          SET invoice_id = $2, po_number = $3, vendor_id = $4, total_amount = $5,
              tax_rate = $6, confidence_score = $7, extracted_payload = $8::jsonb,
              current_state = 'flagged', updated_at = NOW()
        WHERE idempotency_key = $1`,
      [key, next.invoice_id, next.po_number, next.vendor_id, next.total_amount, next.tax_rate, next.confidence_score, JSON.stringify(merged)],
    );

    await client.query(
      `INSERT INTO invoice_audit_log (idempotency_key, invoice_id, state, actor, details)
       VALUES ($1, $2, 'flagged', $3, $4::jsonb)`,
      [key, next.invoice_id, reviewer, JSON.stringify({
        action: 'corrected',
        reason,
        fields,
        correction_id: correction.id,
        source: 'console',
      })],
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505' && err.constraint === 'invoice_id_claim') {
      throw new HttpError(409, 'invoice_id_already_in_use');
    }
    throw err;
  } finally {
    client.release();
  }

  const settlement = await callSettlement(key);
  const settleStatus = settlement.configured === false
    ? 'not_configured'
    : settlement.status === 0
      ? 'unreachable'
      : (settlement.body && settlement.body.status) || 'unknown';

  res.status(settlement.configured === false ? 202 : 200).json({
    status: 'correction_saved',
    correction,
    settlement: {
      configured: settlement.configured,
      http_status: settlement.status,
      outcome: settleStatus,
      result: settlement.body || settlement.error || null,
    },
  });
}));

app.post('/api/invoices/:key/settle', auth('admin'), asyncRoute(async (req, res) => {
  const key = String(req.params.key || '');
  const { rows } = await pool.query('SELECT invoice_id, current_state FROM invoices WHERE idempotency_key = $1', [key]);
  if (!rows[0]) return res.status(404).json({ error: 'invoice_not_found' });
  const settlement = await callSettlement(key);
  res.status(settlement.status === 0 ? 502 : 200).json({
    invoice_id: rows[0].invoice_id,
    current_state: rows[0].current_state,
    settlement,
  });
}));

const publicDir = process.env.CONSOLE_DIST ? path.resolve(process.env.CONSOLE_DIST) : path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { index: false }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(publicDir, 'index.html'));
  });
}

app.use((req, res) => res.status(404).json({ error: 'not_found', path: req.path }));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('[api]', err);
  res.status(status).json({ error: err.message || 'internal_error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[api] listening on :${PORT}`);
  if (!TOKEN_ROLES.size) console.warn('[api] no console tokens configured; all authenticated routes will 401');
});
