import { useCallback, useEffect, useState } from 'react';

const fields = [
  ['po_number', 'PO number', 64],
  ['vendor_id', 'Vendor ID', 64],
  ['vendor_name', 'Vendor name', 255],
  ['currency', 'Currency', 3, '[A-Za-z]{3}'],
  ['expected_amount', 'Expected amount', 13, '[0-9]{1,10}(\\.[0-9]{1,2})?'],
  ['expected_tax_rate', 'Expected tax rate (0–1)', 6, '(0(\\.[0-9]{1,4})?|1(\\.0{1,4})?)'],
  ['status', 'Status', 32, '[A-Za-z][A-Za-z0-9_]*'],
];
const emptyOrder = { currency: 'USD', status: 'OPEN' };
const collection = '/api/purchase-orders';
const itemPath = number => `${collection}/${encodeURIComponent(number)}`;

export default function PurchaseOrders({ api, token }) {
  const [items, setItems] = useState([]);
  const [form, setForm] = useState(null);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setItems((await api(collection, { token })).items);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [api, token]);

  useEffect(() => { load(); }, [load]);

  function open(item) {
    setEditing(item?.po_number ?? null);
    setForm(item ?? emptyOrder);
    setDeleting(null);
    setError('');
    setNotice('');
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await api(editing ? itemPath(editing) : collection, {
        token, method: editing ? 'PUT' : 'POST', body: form,
      });
      setItems(current => [...current.filter(item => item.po_number !== saved.po_number), {
        ...saved, in_use: current.find(item => item.po_number === saved.po_number)?.in_use ?? false,
      }].sort((a, b) => a.po_number.localeCompare(b.po_number)));
      setForm(null);
      setNotice(`Purchase order ${saved.po_number} saved.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api(itemPath(deleting), { token, method: 'DELETE' });
      setItems(current => current.filter(item => item.po_number !== deleting));
      setNotice(`Purchase order ${deleting} deleted.`);
      setDeleting(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const search = filter.trim().toLowerCase();
  const visible = items.filter(item => [item.po_number, item.vendor_id, item.vendor_name]
    .some(value => value.toLowerCase().includes(search)));

  return (
    <main className="review-workspace">
      <div className="screen-frame">
        <div className="review-heading">
          <div><h1>Purchase orders</h1><p>Manage the rules used to match invoices to purchase orders.</p></div>
          <button type="button" className="primary" onClick={() => open()} disabled={busy}>New purchase order</button>
        </div>
        {error && <div className="banner error" role="alert">{error}</div>}
        {notice && <p role="status">{notice}</p>}
        {form && (
          <section className="panel">
            <div className="panel-head"><h2>{editing ? `Edit ${editing}` : 'New purchase order'}</h2></div>
            <form className="correction-form" onSubmit={save}>
              <div className="field-grid">
                {fields.map(([key, label, maxLength, pattern]) => (
                  <label className="field" key={key}>
                    <span>{label}</span>
                    <input required maxLength={maxLength} pattern={pattern} value={form[key] ?? ''}
                      readOnly={key === 'po_number' && editing !== null}
                      onChange={event => setForm({ ...form, [key]: event.target.value })} />
                  </label>
                ))}
              </div>
              <div className="form-actions">
                <button type="button" className="ghost" onClick={() => setForm(null)} disabled={busy}>Cancel</button>
                <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save purchase order'}</button>
              </div>
            </form>
          </section>
        )}
        {deleting && (
          <section className="panel correction-form" aria-label="Confirm deletion">
            <p>Delete purchase order {deleting}?</p>
            <div className="form-actions">
              <button className="ghost" onClick={() => setDeleting(null)} disabled={busy}>Cancel</button>
              <button className="primary" onClick={remove} disabled={busy}>Delete purchase order</button>
            </div>
          </section>
        )}
        <section className="review-queue" aria-label="Purchase orders">
          <div className="queue-header">
            <label className="queue-filter"><span>Search</span>
              <input type="search" value={filter} onChange={event => setFilter(event.target.value)} placeholder="PO number or vendor" />
            </label>
            <button className="ghost" onClick={load} disabled={loading || busy}>Refresh</button>
          </div>
          {loading ? <p className="review-state" role="status">Loading purchase orders…</p> : visible.length ? (
            <table className="invoice-table">
              <thead><tr><th>Purchase order</th><th>Status</th><th>Expected amount</th><th>Tax rate</th><th>Actions</th></tr></thead>
              <tbody>{visible.map(item => (
                <tr key={item.po_number}>
                  <th scope="row"><div className="review-item"><strong>{item.po_number}</strong><span>{item.vendor_name} · {item.vendor_id}</span></div></th>
                  <td>{item.status}</td><td>{item.currency} {item.expected_amount}</td><td>{item.expected_tax_rate}</td>
                  <td>
                    <button className="ghost" onClick={() => open(item)} disabled={busy} aria-label={`Edit ${item.po_number}`}>Edit</button>
                    {item.in_use ? <span className="muted small"> Linked to invoices</span> : (
                      <button className="ghost" disabled={busy} aria-label={`Delete ${item.po_number}`}
                        onClick={() => { setForm(null); setDeleting(item.po_number); setError(''); setNotice(''); }}>Delete</button>
                    )}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          ) : <p className="review-state">{error ? 'Purchase orders could not be displayed.' : 'No purchase orders found.'}</p>}
        </section>
      </div>
    </main>
  );
}
