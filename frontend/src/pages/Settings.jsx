import React, { useEffect, useState } from 'react';

const IG_STEPS = [
  'Open www.instagram.com in your browser and make sure you are logged in.',
  'Open DevTools (F12 or Cmd+Option+I) and go to the Network tab.',
  'In the filter bar, type "www.instagram.com" to show only main-domain requests.',
  'Reload the page. Click the first request in the list (the HTML document, type "Doc").',
  'Right-click it → Copy → Copy as cURL. Paste below.',
];

const PLATFORMS = [
  {
    id: 'tiktok',
    role: 'main',
    label: 'TikTok',
    domain: 'tiktok.com',
    steps: [
      'Open www.tiktok.com in your browser and make sure you are logged in.',
      'Open DevTools (F12 or Cmd+Option+I) and go to the Network tab.',
      'In the filter bar, type "www.tiktok.com" to show only main-domain requests.',
      'Reload the page. Click the first request in the list (the HTML document, type "Doc").',
      'Right-click it → Copy → Copy as cURL. Paste below.',
    ],
  },
  {
    id: 'instagram',
    role: 'main',
    label: 'Instagram — Main account',
    sublabel: 'Used for bookmarks and carousel imports. Keep this your real account.',
    domain: 'instagram.com',
    steps: IG_STEPS,
  },
  {
    id: 'instagram',
    role: 'scraper',
    label: 'Instagram — Scraper account',
    sublabel: 'Used for creator profile syncs. Use a dedicated throwaway account to protect your main.',
    domain: 'instagram.com',
    steps: IG_STEPS,
  },
];

function PlatformCard({ platform, savedAt, onSaved, onDeleted }) {
  const [input, setInput] = useState('');
  const [status, setStatus] = useState(null); // null | 'saving' | 'ok' | 'error'
  const [errorMsg, setErrorMsg] = useState('');

  const apiPath = `/api/settings/cookies/${platform.id}/${platform.role}`;

  async function handleSave() {
    if (!input.trim()) return;
    setStatus('saving');
    setErrorMsg('');
    try {
      const res = await fetch(apiPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ curlCommand: input }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      setStatus('ok');
      setInput('');
      onSaved();
    } catch (err) {
      setStatus('error');
      setErrorMsg(err.message);
    }
  }

  async function handleDelete() {
    await fetch(apiPath, { method: 'DELETE' });
    onDeleted();
  }

  return (
    <div style={{
      border: 'var(--border)',
      marginBottom: '24px',
    }}>
      {/* Header */}
      <div style={{
        padding: '12px 16px',
        borderBottom: 'var(--border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        background: savedAt ? 'var(--color-black)' : 'transparent',
      }}>
        <div>
          <span style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '11px',
            fontWeight: 700,
            letterSpacing: '0.08em',
            textTransform: 'uppercase',
            color: savedAt ? 'var(--color-white)' : 'var(--color-black)',
            display: 'block',
          }}>
            {platform.label}
          </span>
          {platform.sublabel && (
            <span style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '10px',
              color: savedAt ? '#aaa' : '#888',
              letterSpacing: '0.03em',
              marginTop: '2px',
              display: 'block',
            }}>
              {platform.sublabel}
            </span>
          )}
        </div>
        {savedAt ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <span style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '10px',
              color: '#aaa',
              letterSpacing: '0.04em',
            }}>
              saved {new Date(savedAt).toLocaleDateString()}
            </span>
            <button
              onClick={handleDelete}
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: '10px',
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                background: 'transparent',
                border: '1px solid #555',
                color: '#aaa',
                padding: '3px 10px',
                cursor: 'pointer',
              }}
            >
              Remove
            </button>
          </div>
        ) : (
          <span style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '10px',
            color: '#999',
            letterSpacing: '0.04em',
          }}>
            not configured
          </span>
        )}
      </div>

      {/* Instructions */}
      <div style={{ padding: '16px', borderBottom: 'var(--border)' }}>
        <ol style={{
          margin: 0,
          paddingLeft: '20px',
          fontFamily: 'var(--font-mono)',
          fontSize: '11px',
          lineHeight: '1.8',
          color: '#444',
        }}>
          {platform.steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      </div>

      {/* Paste area */}
      <div style={{ padding: '16px' }}>
        <textarea
          value={input}
          onChange={(e) => { setInput(e.target.value); setStatus(null); }}
          placeholder={`Paste cURL command for ${platform.domain} here…`}
          rows={5}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            fontFamily: 'var(--font-mono)',
            fontSize: '10px',
            lineHeight: '1.6',
            border: 'var(--border)',
            padding: '10px',
            resize: 'vertical',
            outline: 'none',
            color: 'var(--color-black)',
            background: '#fafafa',
          }}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '8px' }}>
          <button
            onClick={handleSave}
            disabled={!input.trim() || status === 'saving'}
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '10px',
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              background: input.trim() ? 'var(--color-black)' : '#ccc',
              color: 'var(--color-white)',
              border: 'none',
              padding: '8px 20px',
              cursor: input.trim() ? 'pointer' : 'default',
            }}
          >
            {status === 'saving' ? 'Saving…' : 'Save'}
          </button>
          {status === 'ok' && (
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'green' }}>
              Saved
            </span>
          )}
          {status === 'error' && (
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'red' }}>
              {errorMsg}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function RetryFailedSection() {
  const [retryState, setRetryState] = useState('idle'); // idle | running | done
  const [retryCounts, setRetryCounts] = useState({ total: 0, done: 0 });
  const [statsState, setStatsState] = useState('idle'); // idle | running | done
  const [statsCounts, setStatsCounts] = useState({ total: 0, done: 0, failed: 0 });

  const [platforms, setPlatforms] = useState({});

  async function loadPlatforms() {
    try {
      setPlatforms(await fetch('/api/settings/platforms').then((r) => r.json()));
    } catch { /* ignore */ }
  }

  useEffect(() => {
    loadPlatforms();
    const t = setInterval(loadPlatforms, 15000);
    return () => clearInterval(t);
  }, []);

  async function setPaused(platform, paused) {
    await fetch(`/api/settings/platforms/${platform}/${paused ? 'pause' : 'resume'}`, { method: 'POST' });
    loadPlatforms();
  }

  async function handleRetryAll() {
    setRetryState('running');
    try {
      const result = await fetch('/api/videos/retry-failed', { method: 'POST' }).then((r) => r.json());
      setRetryCounts({ total: result.queued, done: result.queued, skipped: result.skippedPermanent });
    } catch {
      setRetryCounts({ total: 0, done: 0, skipped: 0 });
    }
    setRetryState('done');
    loadPlatforms();
  }

  async function handlePullAllStats() {
    setStatsState('running');
    try {
      const result = await fetch('/api/videos/refresh-all-stats', { method: 'POST' }).then((r) => r.json());
      setStatsCounts({ total: result.total, done: 0, failed: 0 });
    } catch {
      setStatsCounts({ total: 0, done: 0, failed: 0 });
    }
    setStatsState('done');
    loadPlatforms();
  }

  const btnStyle = (running) => ({
    fontFamily: 'var(--font-mono)',
    fontSize: '10px',
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    background: running ? '#ccc' : 'var(--color-black)',
    color: 'var(--color-white)',
    border: 'none',
    padding: '8px 20px',
    cursor: running ? 'default' : 'pointer',
  });

  return (
    <div style={{ border: 'var(--border)', marginBottom: '24px' }}>
      <div style={{
        padding: '12px 16px',
        borderBottom: 'var(--border)',
        fontFamily: 'var(--font-mono)',
        fontSize: '11px',
        fontWeight: 700,
        letterSpacing: '0.08em',
        textTransform: 'uppercase',
      }}>
        Downloads
      </div>
      <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <button
            onClick={handleRetryAll}
            disabled={retryState === 'running'}
            style={btnStyle(retryState === 'running')}
          >
            {retryState === 'running' ? 'Queueing…' : 'Retry All Failed Downloads'}
          </button>
          {retryState === 'done' && (
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: '#666' }}>
              Queued {retryCounts.total} download{retryCounts.total !== 1 ? 's' : ''}
              {retryCounts.skipped ? ` · skipped ${retryCounts.skipped} that no longer exist` : ''}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <button
            onClick={handlePullAllStats}
            disabled={statsState === 'running'}
            style={btnStyle(statsState === 'running')}
          >
            {statsState === 'running'
              ? `Refreshing ${statsCounts.total} videos…`
              : 'Pull All View Counts'}
          </button>
          {statsState === 'done' && (
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: '#666' }}>
              Queued {statsCounts.total} — runs slowly in the background
            </span>
          )}
        </div>
        {['tiktok', 'instagram', 'facebook'].map((name) => {
          const p = platforms[name] || { paused: false, queued: 0, running: false };
          return (
            <div key={name} style={{ display: 'flex', alignItems: 'center', gap: '12px', fontFamily: 'var(--font-mono)', fontSize: '10px' }}>
              <span style={{ width: '80px', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{name}</span>
              <span style={{ flex: 1, color: p.paused ? 'red' : '#666' }}>
                {p.paused
                  ? `Paused until ${new Date(p.pausedUntil).toLocaleString()} (${p.reason})`
                  : p.running ? 'Working' : 'Idle'}
                {` · ${p.queued} queued`}
              </span>
              <button
                onClick={() => setPaused(name, !p.paused)}
                style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', background: 'none', border: 'var(--border)', padding: '4px 10px', cursor: 'pointer' }}
              >
                {p.paused ? 'Resume' : 'Pause 24h'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function JunkSection() {
  const [junk, setJunk] = useState(null); // null = not loaded yet
  const [selected, setSelected] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');

  async function load() {
    setBusy(true);
    setResult('');
    try {
      const rows = await fetch('/api/videos/junk').then((r) => r.json());
      setJunk(rows);
      setSelected(new Set(rows.filter((j) => !j.inNote).map((j) => j.id)));
    } catch {
      setResult('Could not load');
    }
    setBusy(false);
  }

  function toggle(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function handleDelete() {
    if (selected.size === 0) return;
    if (!confirm(`Permanently delete ${selected.size} entr${selected.size === 1 ? 'y' : 'ies'}? This can't be undone.`)) return;
    setBusy(true);
    try {
      const res = await fetch('/api/videos/junk/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...selected] }),
      }).then((r) => r.json());
      await load();
      setResult(`Deleted ${res.deleted.length}${res.refused.length ? `, left ${res.refused.length}` : ''}`);
    } catch {
      setResult('Delete failed');
    }
    setBusy(false);
  }

  const mono = { fontFamily: 'var(--font-mono)', fontSize: '10px' };
  const btn = { ...mono, letterSpacing: '0.08em', textTransform: 'uppercase', background: 'var(--color-black)', color: 'var(--color-white)', border: 'none', padding: '8px 20px', cursor: busy ? 'default' : 'pointer' };

  return (
    <div style={{ border: 'var(--border)', marginBottom: '24px' }}>
      <div style={{ padding: '12px 16px', borderBottom: 'var(--border)', fontFamily: 'var(--font-mono)', fontSize: '11px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase' }}>
        Junk entries
      </div>
      <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ ...mono, color: '#666' }}>
          Failed entries that could never be a video: pasted text, profile pages, several links run together, unsupported sites.
          Nothing is deleted until you tick it and confirm.
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <button onClick={load} disabled={busy} style={btn}>{junk === null ? 'Find junk entries' : 'Refresh'}</button>
          {junk !== null && junk.length > 0 && (
            <button onClick={handleDelete} disabled={busy || selected.size === 0} style={{ ...btn, background: selected.size ? '#b00020' : '#ccc' }}>
              Delete selected ({selected.size})
            </button>
          )}
          <span style={{ ...mono, color: '#666' }}>{result || (junk !== null && junk.length === 0 ? 'None found' : '')}</span>
        </div>
        {junk !== null && junk.map((j) => (
          <label key={j.id} style={{ ...mono, display: 'flex', gap: '10px', alignItems: 'flex-start', cursor: j.inNote ? 'default' : 'pointer' }}>
            <input type="checkbox" checked={selected.has(j.id)} disabled={j.inNote} onChange={() => toggle(j.id)} />
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', wordBreak: 'break-all' }}>{j.url.length > 200 ? `${j.url.slice(0, 200)}…` : j.url || '(empty)'}</span>
              <span style={{ color: '#666' }}>
                {j.message}{j.inNote ? ' · used in a note, so it stays' : ''}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

export default function Settings() {
  const [saved, setSaved] = useState({}); // { 'tiktok:main': '2024-...', 'instagram:main': '...', 'instagram:scraper': '...' }

  async function loadSaved() {
    const res = await fetch('/api/settings/cookies');
    const rows = await res.json();
    const map = {};
    for (const row of rows) map[`${row.platform}:${row.role}`] = row.updated_at;
    setSaved(map);
  }

  useEffect(() => { loadSaved(); }, []);

  return (
    <div style={{ maxWidth: '640px', margin: '0 auto', padding: '32px 24px' }}>
      <h1 style={{
        fontFamily: 'var(--font-mono)',
        fontSize: '12px',
        fontWeight: 700,
        letterSpacing: '0.1em',
        textTransform: 'uppercase',
        marginBottom: '32px',
        color: 'var(--color-black)',
      }}>
        Settings
      </h1>

      <RetryFailedSection />
      <JunkSection />

      <p style={{
        fontFamily: 'var(--font-mono)',
        fontSize: '11px',
        color: '#666',
        lineHeight: '1.7',
        marginBottom: '28px',
      }}>
        To download private or login-gated posts, paste your browser session cookies below.
        Cookies are stored locally in the database and used only for yt-dlp download calls.
        They expire when your browser session expires — re-paste to refresh.
      </p>

      {PLATFORMS.map((p) => (
        <PlatformCard
          key={`${p.id}:${p.role}`}
          platform={p}
          savedAt={saved[`${p.id}:${p.role}`]}
          onSaved={loadSaved}
          onDeleted={loadSaved}
        />
      ))}
    </div>
  );
}
