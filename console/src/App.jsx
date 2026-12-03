import { useCallback, useEffect, useRef, useState } from 'react';
import { demoFetch, demoRoles as publicDemoRoles, demoToken } from './demo.js';
import PurchaseOrders from './PurchaseOrders.jsx';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');
const demoSelection = new URLSearchParams(window.location.search).get('demo');
const demoMode = demoSelection !== null;
const sessionKey = demoMode ? 'recon_demo_token' : 'recon_token';
const sessionStorage = demoMode ? window.sessionStorage : window.localStorage;
const fetchConsole = (path, options) => demoMode ? demoFetch(path, options) : fetch(API_BASE + path, options);

const EDITABLE_FIELDS = ['invoice_id', 'po_number', 'vendor_id', 'total_amount', 'tax_rate'];
const FILTERS = ['flagged', 'approved', 'paid', 'failed', 'rejected', 'matched', 'received', 'all'];
const STATE_LABEL = { flagged: 'Needs review', all: 'All invoices' };
const ROLE_LABEL = {
  admin: 'Administrator',
  reviewer: 'Reviewer',
  uploader: 'Invoice Intake',
};

async function api(path, { token, method = 'GET', body } = {}) {
  const res = await fetchConsole(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function formatAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return value === null || value === undefined ? '—' : String(value);
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

function stateClass(state) {
  return `badge badge-${String(state || 'unknown').toLowerCase()}`;
}

function formFromInvoice(invoice) {
  const ex = invoice?.extracted_payload || {};
  return {
    invoice_id: ex.invoice_id ?? invoice?.invoice_id ?? '',
    po_number: ex.po_number ?? invoice?.po_number ?? '',
    vendor_id: ex.vendor_id ?? invoice?.vendor_id ?? '',
    total_amount: ex.total_amount ?? invoice?.total_amount ?? '',
    tax_rate: ex.tax_rate ?? invoice?.tax_rate ?? '',
  };
}

function describeSettlement(data) {
  const settlement = data?.settlement;
  if (!settlement) return 'Correction saved.';
  if (!settlement.configured) return 'Correction saved. Settlement webhook is not configured.';
  if (settlement.http_status === 0) return `Correction saved, but settlement was unreachable: ${settlement.result || 'error'}`;
  const result = settlement.result || {};
  if (result.status === 'settled') {
    const payout = result.payout || {};
    return `Correction saved and settled: $${formatAmount(payout.amount)} (${payout.transaction_id || 'transaction'}).`;
  }
  if (result.status === 'blocked') {
    return `Correction saved, but payout was blocked: ${(result.issues || []).join(', ') || 'unknown reason'}.`;
  }
  if (result.status === 'already_paid') {
    return 'Correction saved. Invoice was already paid; no second payout was created.';
  }
  return `Correction saved. Settlement response: ${typeof result === 'string' ? result : JSON.stringify(result)}`;
}

export default function App() {
  const [token, setToken] = useState(() => demoToken(demoSelection) || sessionStorage.getItem(sessionKey) || '');
  const [profile, setProfile] = useState(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [demoRoles, setDemoRoles] = useState([]);
  const [signingIn, setSigningIn] = useState(false);
  const [role, setRole] = useState(null);
  const [view, setView] = useState('review');
  const [queue, setQueue] = useState([]);
  const [queueStatus, setQueueStatus] = useState('loading');
  const [queueError, setQueueError] = useState('');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const queueRequest = useRef(0);
  const workspaceRef = useRef(null);
  const [filter, setFilter] = useState('flagged');
  const [selectedKey, setSelectedKey] = useState(null);
  const [detail, setDetail] = useState(null);
  const [pdfUrl, setPdfUrl] = useState(null);
  const [pdfError, setPdfError] = useState('');
  const [form, setForm] = useState({});
  const [reason, setReason] = useState('');
  const [reviewer, setReviewer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  function signOut() {
    queueRequest.current += 1;
    sessionStorage.removeItem(sessionKey);
    if (demoMode) window.history.replaceState(null, '', '?demo');
    setToken(''); setRole(null); setProfile(null); setQueue([]); setSelectedKey(null); setDetail(null);
    setPdfUrl(null); setPdfError(''); setNotice(''); setError(''); setView('review');
    setUsername(''); setPassword(''); setDetailOpen(false); setQueueStatus('loading');
  }

  useEffect(() => {
    if (token) return;
    let active = true;
    api('/api/demo-login')
      .then(data => { if (active) setDemoRoles(data.roles); })
      .catch(() => { if (active) setDemoRoles([]); });
    return () => { active = false; };
  }, [token]);

  async function signIn(path, body) {
    setSigningIn(true);
    setError('');
    try {
      const session = await api(path, { method: 'POST', body });
      sessionStorage.setItem(sessionKey, session.token);
      setToken(session.token);
      setProfile(session);
      setRole(session.role);
      setView(session.role === 'uploader' ? 'upload' : 'review');
      setPassword('');
    } catch (err) {
      setError(err.status === 401 ? 'Invalid username or password.' : err.message);
    } finally {
      setSigningIn(false);
    }
  }

  const loadQueue = useCallback(async (state = filter) => {
    if (!token) return;
    const request = ++queueRequest.current;
    setQueueStatus('loading');
    setQueueError('');
    try {
      const query = state === 'all' ? '' : state;
      const data = await api(`/api/queue?state=${encodeURIComponent(query)}`, { token });
      if (request !== queueRequest.current) return;
      setQueue(data.items || []);
      setQueueStatus('ready');
    } catch (err) {
      if (request !== queueRequest.current) return;
      if (err.status === 401) signOut();
      else {
        setQueueError(err.message);
        setQueueStatus('error');
      }
    }
  }, [token, filter]);

  useEffect(() => {
    if (!token) { setRole(null); setProfile(null); return; }
    (async () => {
      try {
        const me = await api('/api/me', { token });
        setProfile(me);
        setRole(me.role);
        setView((current) => (me.role === 'uploader' ? 'upload' : current));
      } catch (err) {
        if (err.status === 401) signOut();
        else setError(err.message);
      }
    })();
  }, [token]);

  useEffect(() => {
    if (role && role !== 'uploader') loadQueue(filter);
  }, [role, filter, loadQueue]);

  const loadInvoice = useCallback(async (key) => {
    if (!token || !key) return;
    setDetailLoading(true);
    setError('');
    try {
      const data = await api(`/api/invoices/${key}`, { token });
      setDetail(data);
      setSelectedKey(key);
      setForm(formFromInvoice(data.invoice));
      setReason('');
      setReviewer((prev) => prev || data.invoice?.extracted_payload?.reviewer || '');
    } catch (err) {
      if (err.status === 401) signOut();
      else setError(err.message);
    } finally {
      setDetailLoading(false);
    }
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    let objectUrl = null;
    setPdfUrl(null);
    setPdfError('');
    if (!detail?.invoice?.source_url || !token) return undefined;
    (async () => {
      try {
        const res = await fetchConsole(`/api/invoices/${detail.invoice.idempotency_key}/source`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(res.status === 404 ? 'No source document is stored for this invoice.' : 'Could not load the source document.');
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setPdfUrl(objectUrl);
      } catch (err) {
        if (!cancelled) setPdfError(err.message);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [detail?.invoice?.idempotency_key, detail?.invoice?.source_url, token]);

  async function submitCorrection(event) {
    event.preventDefault();
    if (!selectedKey) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const fields = {};
      for (const key of EDITABLE_FIELDS) {
        const value = form[key];
        if (value === '' || value === null || value === undefined) continue;
        fields[key] = value;
      }
      const data = await api(`/api/invoices/${selectedKey}/corrections`, {
        token,
        method: 'POST',
        body: { fields, reason, reviewer: reviewer.trim() || undefined },
      });
      await loadInvoice(selectedKey);
      const message = describeSettlement(data);
      if (data.settlement?.outcome === 'blocked' || data.settlement?.http_status === 0) setError(message);
      else setNotice(message);
      await loadQueue(filter);
    } catch (err) {
      if (err.status === 401) signOut();
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!token || !role) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="brand-mark">IR</div>
          <h1>Invoice Operations Console</h1>
          <p className="muted">
            Sign in to upload invoices or review flagged payments for the n8n reconciliation pipeline.
          </p>
          {error && <div className="banner error">{error}</div>}
          {!demoMode && <form className="login-form" onSubmit={event => {
            event.preventDefault();
            if (username.trim() && password) {
              signIn('/api/login', { username: username.trim(), password });
            }
          }}>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Username"
              autoComplete="username"
              autoFocus
            />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              autoComplete="current-password"
            />
            <button className="primary" type="submit" disabled={signingIn}>Sign in</button>
          </form>}
          {demoRoles.length > 0 && (
            <div className="demo-users">
              <strong>Demo sign-in</strong>
              {demoRoles.map(demoRole => (
                <button
                  className="ghost"
                  key={demoRole}
                  type="button"
                  disabled={signingIn}
                  onClick={() => signIn('/api/demo-login', { role: demoRole })}
                >
                  Continue as {ROLE_LABEL[demoRole]}
                </button>
              ))}
            </div>
          )}
          {!demoMode && demoRoles.length === 0 && (
            <div className="demo-users">
              <strong>Demo sign-in with sample data</strong>
              {publicDemoRoles.map(role => (
                <a className="ghost" key={role} href={`?demo=${role}`}>Continue as {ROLE_LABEL[role]}</a>
              ))}
            </div>
          )}
          {demoMode && <a href={window.location.pathname}>Return to hosted sign-in</a>}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="workspace-header">
        <div className="workspace-brand">
          <span className="workspace-mark" aria-hidden="true">IR</span>
          <strong>{demoMode ? 'Invoice Operations Demo' : 'Invoice Operations'}</strong>
        </div>
        <nav className="workspace-nav" aria-label="Workspace">
          {role !== 'uploader' && (
            <button aria-current={view === 'review' ? 'page' : undefined} onClick={() => { setView('review'); setDetailOpen(false); }}>
              Review queue
            </button>
          )}
          {role !== 'reviewer' && (
            <button aria-current={view === 'upload' ? 'page' : undefined} onClick={() => setView('upload')}>
              Upload invoice
            </button>
          )}
          {role === 'admin' && (
            <button aria-current={view === 'purchase-orders' ? 'page' : undefined} onClick={() => setView('purchase-orders')}>
              Purchase orders
            </button>
          )}
        </nav>
        <div className="workspace-account">
          <span>{profile?.display_name || ROLE_LABEL[role] || role}</span>
          <button className="ghost" onClick={signOut}>Sign out</button>
        </div>
      </header>

      {view === 'purchase-orders' && role === 'admin' ? (
        <PurchaseOrders api={api} token={token} />
      ) : view === 'upload' ? (
        <UploadInvoice token={token} />
      ) : (
        <main ref={workspaceRef} className="review-workspace">
          {!detailOpen ? (
            <div className="screen-frame">
              <div className="review-heading">
                <div>
                  <h1>Review queue</h1>
                  <p>Inspect invoices, compare purchase orders, and resolve exceptions.</p>
                </div>
                {role === 'admin' && (
                  <button className="primary" onClick={() => setView('upload')}>Upload invoice</button>
                )}
              </div>
              <section className="review-queue" aria-label="Invoice queue">
                <div className="queue-header">
                  <div>
                    <h2>Invoices</h2>
                    {queueStatus === 'ready' && <span className="queue-total">{queue.length} invoice{queue.length === 1 ? '' : 's'}</span>}
                  </div>
                  <div className="queue-controls">
                    <label className="queue-filter" htmlFor="invoice-filter">
                      <span>Status</span>
                      <select id="invoice-filter" value={filter} disabled={busy} onChange={event => setFilter(event.target.value)}>
                        {FILTERS.map(state => (
                          <option key={state} value={state}>{STATE_LABEL[state] || state[0].toUpperCase() + state.slice(1)}</option>
                        ))}
                      </select>
                    </label>
                    <button className="ghost" onClick={() => loadQueue()} disabled={queueStatus === 'loading' || busy}>Refresh</button>
                  </div>
                </div>
                <div aria-busy={queueStatus === 'loading'}>
                  {queueStatus === 'loading' && <p className="review-state" role="status">Loading invoices…</p>}
                  {queueStatus === 'error' && (
                    <div className="review-state" role="alert">
                      <strong>Couldn’t load invoices</strong>
                      <p>{queueError}</p>
                      <button className="ghost" onClick={() => loadQueue()}>Try again</button>
                    </div>
                  )}
                  {queueStatus === 'ready' && (queue.length ? (
                    <table className="invoice-table">
                      <thead>
                        <tr>
                          <th scope="col">Invoice</th>
                          <th scope="col" className="table-updated">Updated</th>
                          <th scope="col">Status</th>
                          <th scope="col" className="table-amount">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {queue.map(item => (
                          <tr key={item.idempotency_key}>
                            <th scope="row">
                              <button className="review-item" onClick={() => {
                                setDetail(null);
                                setSelectedKey(item.idempotency_key);
                                setNotice('');
                                setDetailOpen(true);
                                workspaceRef.current.scrollTop = 0;
                                loadInvoice(item.idempotency_key);
                              }}>
                                <strong>{item.invoice_id}</strong>
                                <span>{item.vendor_id}{item.po_number ? ` · ${item.po_number}` : ''}</span>
                              </button>
                            </th>
                            <td className="table-updated">{formatDate(item.updated_at)}</td>
                            <td><span className={stateClass(item.latest_state)}>{STATE_LABEL[item.latest_state] || item.latest_state}</span></td>
                            <td className="table-amount">{item.total_amount == null ? '—' : `$${formatAmount(item.total_amount)}`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="review-state">
                      <strong>No invoices match this status.</strong>
                      {filter !== 'all' && <button className="ghost" onClick={() => setFilter('all')}>View all invoices</button>}
                    </div>
                  ))}
                </div>
              </section>
            </div>
          ) : (
            <section className="review-detail screen-frame" aria-label="Invoice details">
              <button className="ghost queue-back" disabled={busy || detailLoading} onClick={() => setDetailOpen(false)}>← Back to queue</button>
              {error && <div className="banner error" role="alert">{error}</div>}
              {notice && <div className="banner notice" role="status">{notice}</div>}
              {detailLoading && !detail && <p className="review-state" role="status">Loading invoice…</p>}
              {!detail && !detailLoading && error && selectedKey && (
                <div className="review-state">
                  <button className="ghost" onClick={() => loadInvoice(selectedKey)}>Retry invoice</button>
                </div>
              )}
              {detail && (
                <InvoiceDetail
                  detail={detail}
                  pdfUrl={pdfUrl}
                  pdfError={pdfError}
                  form={form}
                  setForm={setForm}
                  reason={reason}
                  setReason={setReason}
                  reviewer={reviewer}
                  setReviewer={setReviewer}
                  onSubmit={submitCorrection}
                  busy={busy || detailLoading}
                />
              )}
            </section>
          )}
        </main>
      )}
    </div>
  );
}

function UploadInvoice({ token }) {
  const [vendorId, setVendorId] = useState('');
  const [invoiceId, setInvoiceId] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const uploadStatus = result?.ingest?.status || result?.status;
  const resultTitle = {
    ignored: 'Invoice already received',
    processing: 'Invoice already processing',
  }[uploadStatus] || 'Invoice queued';

  async function submit(event) {
    event.preventDefault();
    setError('');
    setResult(null);
    if (!vendorId.trim() || !invoiceId.trim()) {
      setError('Vendor ID and invoice ID are required.');
      return;
    }
    if (!file) {
      setError('Choose a PDF invoice to upload.');
      return;
    }
    if (file.type && file.type !== 'application/pdf') {
      setError('Only PDF files are supported.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetchConsole('/api/uploads', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/pdf',
          'X-Vendor-Id': vendorId.trim(),
          'X-Invoice-Id': invoiceId.trim(),
        },
        body: file,
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
      if (!res.ok) throw new Error((data && data.error) || `Upload failed (HTTP ${res.status})`);
      setResult(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="review-workspace">
      <div className="screen-frame intake-frame">
        <div className="review-heading">
          <div>
            <h1>Upload invoice</h1>
            <p>{demoMode ? 'Try uploading a sample PDF. It stays in this browser tab.' : 'Send a PDF for reconciliation against its purchase order.'}</p>
          </div>
        </div>
        <section className="panel upload-panel">
          <div className="upload-section-head">
            <h2>Invoice details</h2>
            <p>Enter the vendor and invoice IDs printed on the document.</p>
          </div>
          {error && <div className="banner error" role="alert">{error}</div>}
          <form className="upload-form" onSubmit={submit}>
            <div className="field-grid">
              <label className="field">
                <span>Vendor ID</span>
                <input value={vendorId} onChange={(e) => setVendorId(e.target.value)} placeholder="VEND-01" />
              </label>
              <label className="field">
                <span>Invoice ID</span>
                <input value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)} placeholder="INV-9001" />
              </label>
            </div>
            <label className="field upload-document">
              <span>Invoice PDF</span>
              <small>PDF only · up to 20 MB</small>
              <input
                type="file"
                accept="application/pdf,.pdf"
                onChange={(e) => setFile(e.target.files?.[0] || null)}
              />
            </label>
            <div className="form-actions">
              <button className="primary" type="submit" disabled={busy}>{busy ? 'Uploading…' : 'Upload invoice'}</button>
            </div>
          </form>
          {result && (
            <div className="upload-result" role="status">
              <div className="panel-head">
                <h3>{resultTitle}</h3>
              </div>
              <dl className="kv">
                <div><dt>Invoice</dt><dd>{result.invoice_id}</dd></div>
                <div><dt>Vendor</dt><dd>{result.vendor_id}</dd></div>
              </dl>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

function InvoiceDetail({ detail, pdfUrl, pdfError, form, setForm, reason, setReason, reviewer, setReviewer, onSubmit, busy }) {
  const { invoice, po, audit, corrections, payment } = detail;
  const extracted = invoice.extracted_payload || {};
  const locked = invoice.current_state === 'paid';

  return (
    <div className="detail-content">
      <div className="detail-head">
        <div>
          <div className="eyebrow">Invoice</div>
          <h2>{invoice.invoice_id}</h2>
          <div className="detail-meta">
            <span className={stateClass(invoice.current_state)}>{STATE_LABEL[invoice.current_state] || invoice.current_state}</span>
            <span className="muted">{invoice.vendor_id}</span>
            <span className="muted">PO {invoice.po_number || '—'}</span>
            <span className="amount">${formatAmount(invoice.total_amount)}</span>
          </div>
        </div>
        <div className="detail-side">
          <span className="muted small">Updated {formatDate(invoice.updated_at)}</span>
          <span className="muted small">Confidence {invoice.confidence_score ?? '—'}</span>
        </div>
      </div>

      <div className="detail-grid">
        <section className="panel source-panel">
          <div className="panel-head">
            <h3>Source document</h3>
            {pdfUrl && <a href={pdfUrl} target="_blank" rel="noreferrer">Open PDF</a>}
          </div>
          {!invoice.source_url && <div className="empty">No source document is stored for this invoice.</div>}
          {invoice.source_url && pdfUrl && <iframe className="pdf-frame" title="Invoice source document" src={pdfUrl} />}
          {invoice.source_url && !pdfUrl && !pdfError && <div className="empty">Loading source document…</div>}
          {invoice.source_url && pdfError && <div className="empty">{pdfError}</div>}
        </section>

        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3>Review &amp; correct</h3><span className="muted small">Audited</span></div>
            {locked ? (
              <div className="empty">This invoice is paid and locked. No further corrections can be submitted.</div>
            ) : (
            <form className="correction-form" onSubmit={onSubmit}>
              <div className="field-grid">
                {EDITABLE_FIELDS.map((key) => (
                  <label key={key} className="field">
                    <span>{key.replace(/_/g, ' ')}</span>
                    <input
                      value={form[key] ?? ''}
                      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                      inputMode={key === 'total_amount' || key === 'tax_rate' ? 'decimal' : 'text'}
                    />
                  </label>
                ))}
              </div>
              <label className="field">
                <span>Reason for correction</span>
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} rows={3} placeholder="What was wrong and how was it verified against the source?" />
              </label>
              <label className="field">
                <span>Reviewer</span>
                <input value={reviewer} onChange={(e) => setReviewer(e.target.value)} placeholder="Your name or Slack handle" />
              </label>
              <div className="form-actions">
                <span className="hint">{demoMode ? 'Changes stay in this browser tab.' : 'tax_rate is a decimal (0.05 = 5%). Corrections trigger settlement through the gate.'}</span>
                <button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : demoMode ? 'Save demo correction' : 'Save correction & settle'}</button>
              </div>
            </form>
            )}
          </section>

          <section className="panel">
            <div className="panel-head"><h3>PO comparison</h3></div>
            {po ? (
              <table className="compare">
                <thead><tr><th></th><th>Invoice</th><th>Purchase order</th></tr></thead>
                <tbody>
                  <CompareRow label="Vendor" left={extracted.vendor_id ?? invoice.vendor_id} right={po.vendor_id} />
                  <CompareRow label="PO number" left={extracted.po_number ?? invoice.po_number} right={po.po_number} />
                  <CompareRow label="Amount" left={`$${formatAmount(extracted.total_amount ?? invoice.total_amount)}`} right={`$${formatAmount(po.expected_amount)}`} />
                  <CompareRow label="Tax rate" left={extracted.tax_rate ?? invoice.tax_rate} right={po.expected_tax_rate} />
                  <CompareRow label="Currency" left={extracted.currency ?? '—'} right={po.currency} />
                  <CompareRow label="Status" left={extracted.status ?? '—'} right={po.status} />
                </tbody>
              </table>
            ) : (
              <div className="empty">No purchase order matched this invoice.</div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head"><h3>Payment</h3></div>
            {payment ? (
              <dl className="kv">
                <div><dt>Status</dt><dd><span className={stateClass(payment.status === 'SETTLED' ? 'paid' : 'failed')}>{payment.status}</span></dd></div>
                <div><dt>Amount</dt><dd>${formatAmount(payment.amount)}</dd></div>
                <div><dt>Transaction</dt><dd className="mono">{payment.transaction_id}</dd></div>
                <div><dt>Settled</dt><dd>{formatDate(payment.settled_at)}</dd></div>
              </dl>
            ) : (
              <div className="empty">No payout recorded.</div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head"><h3>Audit timeline</h3><span className="muted small">{audit.length} events</span></div>
            <ol className="timeline">
              {audit.map((event) => (
                <li key={event.audit_id}>
                  <div className="timeline-row">
                    <span className={stateClass(event.state)}>{event.state}</span>
                    <span className="muted small">{event.actor}</span>
                    <span className="muted small">{formatDate(event.created_at)}</span>
                  </div>
                  <details>
                    <summary>details</summary>
                    <pre>{JSON.stringify(event.details, null, 2)}</pre>
                  </details>
                </li>
              ))}
            </ol>
          </section>

          <section className="panel">
            <div className="panel-head"><h3>Corrections</h3><span className="muted small">{corrections.length}</span></div>
            {corrections.length ? (
              <ul className="corrections">
                {corrections.map((c) => (
                  <li key={c.id}>
                    <div className="timeline-row">
                      <strong>{c.reviewer}</strong>
                      <span className="muted small">{formatDate(c.created_at)}</span>
                    </div>
                    <p>{c.reason}</p>
                    <details>
                      <summary>after payload</summary>
                      <pre>{JSON.stringify(c.after_payload, null, 2)}</pre>
                    </details>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="empty">No corrections recorded.</div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function CompareRow({ label, left, right }) {
  const normalize = (v) => String(v ?? '').trim().toLowerCase();
  const mismatch = left !== undefined && right !== undefined && normalize(left) !== normalize(right);
  return (
    <tr className={mismatch ? 'mismatch' : ''}>
      <th>{label}</th>
      <td>{left ?? '—'}</td>
      <td>{right ?? '—'}</td>
    </tr>
  );
}
