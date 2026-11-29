import React, { useCallback, useEffect, useRef, useState } from 'react';
import TagInput from '../components/TagInput.jsx';
import {
  getReference,
  listReferences,
  saveReference,
  searchReferences,
  setHiddenReferenceTags,
  tagReference,
  updateReference,
} from '../api.js';

const PLATFORM_LABEL = {
  instagram: 'IG',
  tiktok: 'TT',
  youtube: 'YT',
  x: 'X',
  facebook: 'FB',
  other: 'Link',
};

function compact(n) {
  if (n == null || Number.isNaN(Number(n))) return null;
  const value = Number(n);
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toLocaleString('en-GB');
}

function captureLabel(item) {
  if (item.videoStatus === 'pending' || item.videoStatus === 'processing' || item.videoStatus === 'queued') return 'Downloading';
  if (item.capture === 'full') return item.hasTranscript ? 'Video + transcript' : 'Video';
  if (item.capture === 'metadata') return 'Metadata';
  return 'Link only';
}

function metricLine(metrics) {
  if (!metrics) return null;
  const parts = [];
  const views = compact(metrics.viewCount);
  const likes = compact(metrics.likeCount);
  const comments = compact(metrics.commentCount);
  if (views) parts.push(`${views} views`);
  if (likes) parts.push(`${likes} likes`);
  if (comments) parts.push(`${comments} comments`);
  return parts.join(' · ');
}

const chip = (active) => ({
  fontFamily: 'var(--font-mono)',
  fontSize: '8px',
  letterSpacing: '0.06em',
  textTransform: 'uppercase',
  padding: '4px 10px',
  border: 'var(--border)',
  background: active ? 'var(--color-black)' : 'transparent',
  color: active ? 'var(--color-white)' : 'var(--color-black)',
  cursor: 'pointer',
});

export default function References() {
  const [data, setData] = useState({ items: [], hiddenTags: [], hiddenCount: 0, tags: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tag, setTag] = useState('');
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [includeHidden, setIncludeHidden] = useState(false);
  const [showSave, setShowSave] = useState(false);
  const [selectedId, setSelectedId] = useState(null);

  const load = useCallback(async () => {
    try {
      const next = activeQuery
        ? await searchReferences({ q: activeQuery, tag: tag || undefined, includeHidden })
        : await listReferences({ tag: tag || undefined, includeHidden });
      setData(next);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [activeQuery, tag, includeHidden]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const pending = data.items.some((item) => ['pending', 'processing', 'queued'].includes(item.videoStatus));
    if (!pending) return undefined;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [data.items, load]);

  async function toggleHidden(name, hidden) {
    await setHiddenReferenceTags(hidden ? { unhide: [name] } : { hide: [name] });
    await load();
  }

  const hiddenSet = new Set(data.hiddenTags || []);

  return (
    <div style={{ minHeight: '100vh', background: 'var(--color-bg)' }}>
      <div style={{
        padding: '12px 24px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        borderBottom: 'var(--border)',
        background: 'var(--color-white)',
        flexWrap: 'wrap',
      }}>
        <span className="label">
          {data.items.length} reference{data.items.length === 1 ? '' : 's'}
          {data.hiddenCount > 0 && (
            <span style={{ color: 'var(--color-muted)', marginLeft: '8px' }}>
              · {data.hiddenCount} hidden
            </span>
          )}
        </span>
        <form
          onSubmit={(e) => { e.preventDefault(); setActiveQuery(query.trim()); }}
          style={{ display: 'flex', gap: '6px', flex: '1 1 220px', maxWidth: '420px' }}
        >
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search caption, notes, handle, transcript"
            aria-label="Search references"
            style={{ fontSize: '13px' }}
          />
          <button type="submit">Search</button>
          {activeQuery && (
            <button type="button" onClick={() => { setQuery(''); setActiveQuery(''); }}>Clear</button>
          )}
        </form>
        <button className="primary" onClick={() => setShowSave(true)}>+ Save URL</button>
      </div>

      <div style={{
        padding: '10px 24px',
        display: 'flex',
        gap: '6px',
        flexWrap: 'wrap',
        alignItems: 'center',
        borderBottom: 'var(--border)',
        background: 'var(--color-white)',
      }}>
        <button style={chip(!tag)} onClick={() => setTag('')}>All</button>
        {(data.tags || []).map((name) => (
          <span key={name} style={{ display: 'inline-flex', alignItems: 'center', gap: '2px' }}>
            <button style={chip(tag === name)} onClick={() => setTag(tag === name ? '' : name)}>
              {name}{hiddenSet.has(name) ? ' · hidden' : ''}
            </button>
            <button
              title={hiddenSet.has(name) ? `Show ${name} in the main view` : `Hide ${name} from the main view`}
              onClick={() => toggleHidden(name, hiddenSet.has(name))}
              style={{ ...chip(false), padding: '4px 6px' }}
            >
              {hiddenSet.has(name) ? 'Show' : 'Hide'}
            </button>
          </span>
        ))}
        <button style={chip(includeHidden)} onClick={() => setIncludeHidden((v) => !v)}>
          {includeHidden ? 'Showing hidden' : 'Show hidden'}
        </button>
      </div>

      {error && (
        <p style={{ padding: '12px 24px', color: '#c00', fontFamily: 'var(--font-mono)', fontSize: '11px' }}>{error}</p>
      )}

      <main style={{ padding: '24px' }}>
        {loading && data.items.length === 0 ? (
          <p className="label">Loading...</p>
        ) : data.items.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '80px 24px' }}>
            <p style={{
              fontFamily: 'var(--font-mono)', fontSize: '12px', letterSpacing: '0.08em',
              textTransform: 'uppercase', color: 'var(--color-muted)', marginBottom: '12px',
            }}>
              {activeQuery || tag ? 'Nothing matches' : 'No reference posts yet'}
            </p>
            {!activeQuery && !tag ? (
              <>
                <p style={{ color: 'var(--color-muted)', fontSize: '13px', marginBottom: '24px', maxWidth: '420px', marginLeft: 'auto', marginRight: 'auto' }}>
                  Save a sponsored post by URL. It stays on this list, out of the Videos library.
                  Tag it (brand-deals, chatgpt) and hide a tag when you do not want it in this view.
                </p>
                <button className="primary" onClick={() => setShowSave(true)}>+ Save a URL</button>
              </>
            ) : (
              <p style={{ color: 'var(--color-muted)', fontSize: '13px', maxWidth: '420px', marginLeft: 'auto', marginRight: 'auto' }}>
                Nothing in this view matches. Show hidden tags, or clear the search.
              </p>
            )}
          </div>
        ) : (
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
            gap: '8px',
          }}>
            {data.items.map((item) => (
              <ReferenceCard key={item.id} item={item} onOpen={() => setSelectedId(item.id)} />
            ))}
          </div>
        )}
      </main>

      {showSave && (
        <SaveModal
          onClose={() => setShowSave(false)}
          onSaved={(item) => { setShowSave(false); setSelectedId(item.id); load(); }}
        />
      )}
      {selectedId && (
        <DetailModal
          id={selectedId}
          hiddenTags={data.hiddenTags || []}
          onClose={() => setSelectedId(null)}
          onChanged={load}
        />
      )}
    </div>
  );
}

function ReferenceCard({ item, onOpen }) {
  const metrics = metricLine(item.metrics);
  return (
    <button
      onClick={onOpen}
      style={{
        textAlign: 'left',
        padding: 0,
        border: 'var(--border)',
        background: 'var(--color-white)',
        display: 'flex',
        flexDirection: 'column',
        textTransform: 'none',
        letterSpacing: 'normal',
        fontFamily: 'var(--font-body)',
        color: 'var(--color-black)',
      }}
    >
      <div style={{ aspectRatio: '16/10', background: '#eee', position: 'relative', overflow: 'hidden' }}>
        {item.thumbnailUrl ? (
          <img src={item.thumbnailUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
        ) : (
          <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <span className="badge">{PLATFORM_LABEL[item.platform] || item.platform}</span>
          </div>
        )}
        <span style={{
          position: 'absolute', top: '8px', left: '8px',
          background: 'var(--color-white)',
          border: 'var(--border)',
          fontFamily: 'var(--font-mono)',
          fontSize: '8px',
          letterSpacing: '0.06em',
          padding: '2px 6px',
        }}>
          {PLATFORM_LABEL[item.platform] || item.platform}
        </span>
      </div>
      <div style={{ padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <p style={{
          fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700,
          letterSpacing: '0.04em', textTransform: 'uppercase',
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          {item.creatorHandle ? `@${item.creatorHandle}` : (item.title || 'Untitled')}
        </p>
        <p style={{
          fontSize: '12px', color: 'var(--color-muted)',
          display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          minHeight: '32px',
        }}>
          {item.caption || item.metadataError || item.url}
        </p>
        {item.notes ? (
          <p style={{
            fontSize: '12px',
            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          }}>
            {item.notes}
          </p>
        ) : null}
        {item.tags?.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
            {item.tags.map((name) => (
              <span key={name} style={{
                fontFamily: 'var(--font-mono)', fontSize: '8px', letterSpacing: '0.04em',
                border: 'var(--border)', padding: '1px 5px',
                opacity: item.hidden ? 0.6 : 1,
              }}>
                {name}
              </span>
            ))}
          </div>
        )}
        <p style={{ fontFamily: 'var(--font-mono)', fontSize: '8px', letterSpacing: '0.04em', color: 'var(--color-muted)' }}>
          {captureLabel(item)}{metrics ? ` · ${metrics}` : ''}
        </p>
      </div>
    </button>
  );
}

function SaveModal({ onClose, onSaved }) {
  const [url, setUrl] = useState('');
  const [tags, setTags] = useState([]);
  const tagsRef = useRef([]);
  const [notes, setNotes] = useState('');
  const [creatorHandle, setCreatorHandle] = useState('');
  const [caption, setCaption] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function onSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const item = await saveReference({
        url,
        tags: tagsRef.current,
        notes,
        creatorHandle: creatorHandle || undefined,
        caption: caption || undefined,
      });
      onSaved(item);
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <Overlay onClose={onClose}>
      <p className="label" style={{ marginBottom: '16px' }}>Save reference URL</p>
      <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <input
          type="url"
          required
          autoFocus
          placeholder="Instagram, TikTok, YouTube Shorts, or X link"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-label="Post URL"
        />
        <div>
          <p className="label" style={{ marginBottom: '6px' }}>Tags</p>
          <TagInput tags={tags} onChange={(next) => { tagsRef.current = next; setTags(next); }} />
        </div>
        <textarea
          rows={3}
          placeholder="Notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          aria-label="Notes"
        />
        <details>
          <summary style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', letterSpacing: '0.06em', textTransform: 'uppercase', cursor: 'pointer' }}>
            If the platform blocks the fetch
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
            <input
              placeholder="@handle"
              value={creatorHandle}
              onChange={(e) => setCreatorHandle(e.target.value)}
              aria-label="Creator handle"
            />
            <textarea
              rows={2}
              placeholder="Caption"
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              aria-label="Caption"
            />
          </div>
        </details>
        {error && <p style={{ color: '#c00', fontSize: '12px' }}>{error}</p>}
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
        <p style={{ fontSize: '12px', color: 'var(--color-muted)' }}>
          Instagram, TikTok and YouTube pull handle, caption, thumbnail and public counts, then queue the video.
          If a platform blocks that, the link and anything you typed are kept anyway.
        </p>
      </form>
    </Overlay>
  );
}

function DetailModal({ id, hiddenTags, onClose, onChanged }) {
  const [item, setItem] = useState(null);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await getReference(id);
      setItem(next);
      setNotes(next.notes || '');
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  async function onTags(next) {
    const prev = item?.tags || [];
    const add = next.filter((tag) => !prev.includes(tag));
    const remove = prev.filter((tag) => !next.includes(tag));
    try {
      const updated = await tagReference(id, { add, remove });
      setItem(updated);
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  }

  async function saveNotes() {
    if (!item || notes === item.notes) return;
    try {
      const updated = await updateReference(id, { notes });
      setItem(updated);
      onChanged();
    } catch (err) {
      setError(err.message);
    }
  }

  async function toggleHidden(name, hidden) {
    await setHiddenReferenceTags(hidden ? { unhide: [name] } : { hide: [name] });
    onChanged();
  }

  const metrics = item ? metricLine(item.metrics) : null;

  return (
    <Overlay onClose={onClose} wide>
      {!item ? (
        <p className="label">{error || 'Loading...'}</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', alignItems: 'baseline' }}>
            <p className="label">{PLATFORM_LABEL[item.platform] || item.platform} · {captureLabel(item)}</p>
            <a href={item.url} target="_blank" rel="noopener noreferrer" style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', letterSpacing: '0.06em', textTransform: 'uppercase', borderBottom: '1px solid var(--color-black)' }}>
              Open post
            </a>
          </div>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '14px', letterSpacing: '0.04em', textTransform: 'uppercase' }}>
            {item.creatorHandle ? `@${item.creatorHandle}` : 'Unknown creator'}
          </h2>
          {item.thumbnailUrl && (
            <img src={item.thumbnailUrl} alt="" style={{ width: '100%', maxHeight: '240px', objectFit: 'cover', border: 'var(--border)' }} />
          )}
          {item.videoStatus === 'ready' && item.manifestId && (
            <video src={`/media/${item.manifestId}/video.mp4`} controls playsInline style={{ width: '100%', maxHeight: '420px', background: '#000' }} />
          )}
          {metrics && <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px' }}>{metrics}</p>}
          {item.caption && <p style={{ fontSize: '14px', whiteSpace: 'pre-wrap' }}>{item.caption}</p>}
          {item.metadataError && item.capture === 'url_only' && (
            <p style={{ fontSize: '12px', color: 'var(--color-muted)' }}>{item.metadataError}</p>
          )}
          <div>
            <p className="label" style={{ marginBottom: '6px' }}>Tags</p>
            <TagInput tags={item.tags || []} onChange={onTags} />
            {item.tags?.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' }}>
                {item.tags.map((name) => {
                  const hidden = hiddenTags.includes(name);
                  return (
                    <button key={name} style={chip(hidden)} onClick={() => toggleHidden(name, hidden)}>
                      {hidden ? `Show ${name}` : `Hide ${name}`}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div>
            <p className="label" style={{ marginBottom: '6px' }}>Notes</p>
            <textarea
              rows={4}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              onBlur={saveNotes}
              aria-label="Notes"
              placeholder="Why this is worth keeping"
            />
          </div>
          {item.transcript?.text && (
            <div>
              <p className="label" style={{ marginBottom: '6px' }}>Transcript</p>
              <p style={{ fontSize: '13px', whiteSpace: 'pre-wrap', color: 'var(--color-muted)' }}>{item.transcript.text}</p>
            </div>
          )}
          {error && <p style={{ color: '#c00', fontSize: '12px' }}>{error}</p>}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button onClick={onClose}>Close</button>
          </div>
        </div>
      )}
    </Overlay>
  );
}

function Overlay({ children, onClose, wide = false }) {
  return (
    <div
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100,
        padding: '16px',
      }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div style={{
        background: 'var(--color-white)',
        border: 'var(--border)',
        padding: '28px',
        width: wide ? '640px' : '480px',
        maxWidth: '100%',
        maxHeight: 'calc(100vh - 32px)',
        overflow: 'auto',
      }}>
        {children}
      </div>
    </div>
  );
}
