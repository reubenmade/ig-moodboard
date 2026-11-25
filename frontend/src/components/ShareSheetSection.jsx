import React, { useEffect, useState } from 'react';

const mono = { fontFamily: 'var(--font-mono)', fontSize: '10px' };
const help = { ...mono, fontSize: '11px', color: '#666', lineHeight: 1.7 };

async function api(path, opts = {}) {
  const res = await fetch(`/api/api-keys${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

export default function ShareSheetSection() {
  const [keys, setKeys] = useState([]);
  const [newKey, setNewKey] = useState(null); // shown once
  const [copied, setCopied] = useState('');
  const [error, setError] = useState(null);

  const endpoint = `${window.location.origin}/api/quick-add`;

  const load = () => api('').then(setKeys).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  async function handleCreate() {
    setError(null);
    try {
      const created = await api('', { method: 'POST', body: JSON.stringify({ name: 'iPhone share sheet' }) });
      setNewKey(created.key);
      load();
    } catch (e) { setError(e.message); }
  }

  async function handleRevoke(id) {
    if (!window.confirm('Revoke this key? Any Shortcut using it will stop working.')) return;
    try { await api(`/${id}`, { method: 'DELETE' }); load(); } catch (e) { setError(e.message); }
  }

  async function copy(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 1500);
    } catch { /* clipboard blocked — the text is selectable */ }
  }

  return (
    <div style={{ border: 'var(--border)', marginBottom: '24px' }}>
      <div style={{
        padding: '12px 16px', borderBottom: 'var(--border)', ...mono, fontSize: '11px',
        fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase',
      }}>
        iPhone Share Sheet
      </div>
      <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <p style={help}>
          Save a post straight from the Instagram or TikTok share sheet. Create a key, then build a
          Shortcut that sends the shared link to this server.
        </p>

        <div>
          <p className="label" style={{ marginBottom: '4px' }}>Endpoint</p>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <code style={{ ...mono, flex: 1, minWidth: 0, overflowWrap: 'anywhere', userSelect: 'all' }}>{endpoint}</code>
            <button onClick={() => copy(endpoint, 'endpoint')}>{copied === 'endpoint' ? 'Copied' : 'Copy'}</button>
          </div>
        </div>

        {newKey && (
          <div style={{ border: '1px solid var(--color-black)', padding: '12px', background: '#fffbe6' }}>
            <p className="label" style={{ marginBottom: '6px', color: 'var(--color-black)' }}>
              New key — copy it now, it won't be shown again
            </p>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <code style={{ ...mono, flex: 1, minWidth: 0, overflowWrap: 'anywhere', userSelect: 'all' }}>{newKey}</code>
              <button className="primary" onClick={() => copy(newKey, 'key')}>{copied === 'key' ? 'Copied' : 'Copy'}</button>
            </div>
          </div>
        )}

        <div>
          <button className="primary" onClick={handleCreate}>Create API Key</button>
        </div>

        {keys.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {keys.map((k) => (
              <div key={k.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', ...mono }}>
                <code>{k.prefix}…</code>
                <span style={{ flex: 1, minWidth: '140px', color: '#666' }}>
                  {k.name} · {k.last_used_at ? `last used ${new Date(k.last_used_at).toLocaleDateString()}` : 'never used'}
                </span>
                <button onClick={() => handleRevoke(k.id)}>Revoke</button>
              </div>
            ))}
          </div>
        )}

        {error && <p style={{ ...mono, color: '#c00' }}>{error}</p>}

        <details>
          <summary style={{ ...mono, cursor: 'pointer', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
            Shortcut setup
          </summary>
          <ol style={{ ...help, paddingLeft: '18px', marginTop: '8px' }}>
            <li>Shortcuts app → new shortcut → tap ⓘ → turn on <b>Show in Share Sheet</b>, accepting URLs and Text.</li>
            <li>Add <b>Get Contents of URL</b>. URL: the endpoint above. Method: <b>POST</b>.</li>
            <li>Headers: <code>Authorization</code> = <code>Bearer &lt;your key&gt;</code>.</li>
            <li>Request Body: <b>JSON</b>, one Text field <code>text</code> = <b>Shortcut Input</b>.</li>
            <li>Add <b>Get Dictionary Value</b> for key <code>message</code>, then <b>Show Notification</b> with it.</li>
          </ol>
          <p style={{ ...help, marginTop: '6px' }}>
            Any text containing a link works — the first Instagram, TikTok or Ad Library URL in it is saved.
          </p>
        </details>
      </div>
    </div>
  );
}
