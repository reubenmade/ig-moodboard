import React, { useEffect, useState } from 'react';

// OAuth consent screen for the MCP connector. The MCP server sends the browser here with a
// signed `request`; this page only renders once you're signed in to the app (App.jsx shows
// Login first otherwise), so approving is a single click.
const mono = { fontFamily: 'var(--font-mono)', letterSpacing: '0.04em' };
const button = (primary) => ({
  ...mono,
  flex: 1,
  fontSize: '10px',
  letterSpacing: '0.08em',
  textTransform: 'uppercase',
  padding: '10px 16px',
  background: primary ? 'var(--color-black)' : 'var(--color-white)',
  color: primary ? 'var(--color-white)' : 'var(--color-black)',
  border: 'var(--border)',
  cursor: 'pointer',
});

export default function McpAuthorize() {
  const request = new URLSearchParams(window.location.search).get('request') || '';
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`/api/mcp-approval?request=${encodeURIComponent(request)}`)
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || 'Could not load this request');
        setInfo(data);
      })
      .catch((e) => setError(e.message));
  }, [request]);

  async function decide(approve) {
    setBusy(true);
    setError('');
    try {
      const r = await fetch('/api/mcp-approval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request, approve }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Approval failed');
      window.location.assign(data.redirect);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 16px' }}>
      <div style={{ width: '320px', maxWidth: '100%', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ ...mono, fontSize: '11px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase' }}>
          Authorize MCP access
        </div>
        {info && (
          <div style={{ ...mono, fontSize: '12px', lineHeight: 1.6 }}>
            <strong>{info.clientName}</strong> wants read access to your Vinspo analytics.
            {info.redirectHost && <> You'll be sent back to <strong>{info.redirectHost}</strong>.</>}
          </div>
        )}
        {error && <div style={{ ...mono, fontSize: '10px', color: '#c00' }}>{error}</div>}
        {info && (
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" style={button(false)} disabled={busy} onClick={() => decide(false)}>Deny</button>
            <button type="button" style={{ ...button(true), opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={() => decide(true)} autoFocus>
              {busy ? 'Redirecting…' : 'Approve'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
