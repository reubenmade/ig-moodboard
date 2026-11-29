import { randomUUID } from 'crypto';
import db, { getAppSetting, setAppSetting } from './db.js';
import { canonicalizeUrl } from './canonicalize.js';
import { getVideoMetadata, platformForUrl } from './downloader.js';
import { enqueue } from './platformGuard.js';
import { readManifest, initVideoDir, writeManifest } from './storage.js';
import { downloadAndProcess } from './pipeline.js';

const HIDDEN_TAGS_KEY = 'hidden_external_tags';
const NOTES_MAX = 20_000;
const CAPTION_MAX = 10_000;

// Platforms we ask yt-dlp about. Anything else is stored as a link plus whatever
// the caller typed. Instagram and TikTok are the pipeline's home turf; YouTube
// and X go through the same yt-dlp path and fall back to the link when it fails.
const SCRAPE_PLATFORMS = new Set(['instagram', 'tiktok', 'youtube', 'x', 'facebook']);
// Video file + transcript only where the existing download pipeline can run.
const DOWNLOAD_PLATFORMS = new Set(['instagram', 'tiktok', 'youtube', 'x', 'facebook']);

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'fbclid', 'gclid', 'igsh', 'igshid', 'si', 's', 't', 'ref_src', 'ref_url', 'feature',
]);

export class ExternalSaveError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Lower-case, strip a leading hash, turn spaces into hyphens. Null if unusable. */
export function normalizeTag(raw) {
  if (typeof raw !== 'string') return null;
  let tag = raw.trim().toLowerCase().replace(/^#+/, '');
  tag = tag.replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!TAG_RE.test(tag)) return null;
  return tag;
}

function normalizeTagList(values, label = 'tag') {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new ExternalSaveError(`${label} must be a list of strings`);
  const out = [];
  for (const value of values) {
    const tag = normalizeTag(value);
    if (!tag) throw new ExternalSaveError(`Invalid ${label} "${value}". Use letters, numbers, and hyphens.`);
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

function cleanHandle(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') throw new ExternalSaveError('creatorHandle must be a string');
  const handle = raw.trim().replace(/^@+/, '');
  if (!handle) return null;
  if (handle.length > 80 || /\s/.test(handle)) throw new ExternalSaveError('creatorHandle is not a usable handle');
  return handle;
}

function cleanText(raw, field, max) {
  if (raw == null) return null;
  if (typeof raw !== 'string') throw new ExternalSaveError(`${field} must be a string`);
  const text = raw.trim();
  if (text.length > max) throw new ExternalSaveError(`${field} is too long`);
  return text || null;
}

/**
 * Stable identity for dedup. Same post under different share URLs collapses
 * when the id is in the path (Instagram shortcode, TikTok video id, YouTube
 * video id, X status id). Tracking query params are dropped.
 */
export function normalizeExternalUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new ExternalSaveError('url is required');
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) throw new ExternalSaveError('url must be an http(s) link');
  let u;
  try { u = new URL(trimmed); } catch { throw new ExternalSaveError('url is not a valid link'); }
  u.hash = '';
  const host = u.hostname.replace(/^www\./, '').toLowerCase();

  if (host === 'instagram.com' || host === 'instagr.am') {
    const asIg = host === 'instagr.am' ? new URL(u.toString().replace(u.hostname, 'www.instagram.com')) : u;
    const canon = canonicalizeUrl(asIg.toString());
    if (canon?.normalizedUrl) {
      return { platform: 'instagram', normalizedUrl: canon.normalizedUrl, canonicalId: canon.canonicalId };
    }
    const path = asIg.pathname.replace(/\/+$/, '') || '/';
    return { platform: 'instagram', normalizedUrl: `https://www.instagram.com${path}`, canonicalId: null };
  }

  if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com' || host === 't.tiktok.com') {
    const canon = canonicalizeUrl(u.toString());
    if (canon?.canonicalId && canon.normalizedUrl) {
      return { platform: 'tiktok', normalizedUrl: canon.normalizedUrl, canonicalId: canon.canonicalId };
    }
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return { platform: 'tiktok', normalizedUrl: `https://${host}${path}`, canonicalId: null };
  }

  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be') {
    let id = null;
    if (host === 'youtu.be') id = u.pathname.split('/').filter(Boolean)[0] || null;
    else {
      const inPath = u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]+)/);
      id = u.searchParams.get('v') || inPath?.[1] || null;
    }
    if (id && !/^[A-Za-z0-9_-]+$/.test(id)) id = null;
    if (id) {
      return { platform: 'youtube', normalizedUrl: `https://www.youtube.com/watch?v=${id}`, canonicalId: `youtube:${id}` };
    }
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return { platform: 'youtube', normalizedUrl: `https://www.youtube.com${path}`, canonicalId: null };
  }

  if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com' || host === 'mobile.x.com') {
    const status = u.pathname.match(/\/status(?:es)?\/(\d+)/);
    if (status) {
      return { platform: 'x', normalizedUrl: `https://x.com/i/status/${status[1]}`, canonicalId: `x:${status[1]}` };
    }
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return { platform: 'x', normalizedUrl: `https://x.com${path}`, canonicalId: null };
  }

  if (host === 'facebook.com' || host === 'm.facebook.com' || host === 'fb.watch') {
    const canon = host === 'facebook.com' ? canonicalizeUrl(u.toString()) : null;
    if (canon?.normalizedUrl) {
      return { platform: 'facebook', normalizedUrl: canon.normalizedUrl, canonicalId: canon.canonicalId };
    }
    return { platform: 'facebook', normalizedUrl: stripTracking(u), canonicalId: null };
  }

  return { platform: 'other', normalizedUrl: stripTracking(u), canonicalId: null };
}

function stripTracking(u) {
  const url = new URL(u.toString());
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (TRACKING_PARAMS.has(lower) || lower.startsWith('utm_')) url.searchParams.delete(key);
  }
  url.hash = '';
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const params = url.searchParams.toString();
  return `${url.protocol}//${host}${path}${params ? `?${params}` : ''}`;
}

function rowById(id) {
  return db.prepare('SELECT * FROM external_saves WHERE id = ?').get(id) || null;
}

function rowByNormalized(normalizedUrl) {
  return db.prepare('SELECT * FROM external_saves WHERE normalized_url = ?').get(normalizedUrl) || null;
}

function rowByCanonical(canonicalId, exceptId = null) {
  if (!canonicalId) return null;
  if (exceptId) {
    return db.prepare('SELECT * FROM external_saves WHERE canonical_id = ? AND id != ?').get(canonicalId, exceptId) || null;
  }
  return db.prepare('SELECT * FROM external_saves WHERE canonical_id = ?').get(canonicalId) || null;
}

function tagsFor(id) {
  return db.prepare('SELECT tag FROM external_save_tags WHERE save_id = ? ORDER BY tag ASC').all(id).map((r) => r.tag);
}

function tagsForMany(ids) {
  const map = new Map(ids.map((id) => [id, []]));
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT save_id, tag FROM external_save_tags WHERE save_id IN (${placeholders}) ORDER BY tag ASC`).all(...ids);
  for (const row of rows) map.get(row.save_id).push(row.tag);
  return map;
}

function addTags(id, tags) {
  const now = new Date().toISOString();
  const ins = db.prepare('INSERT OR IGNORE INTO external_save_tags (save_id, tag, created_at) VALUES (?, ?, ?)');
  const txn = db.transaction((list) => {
    for (const tag of list) ins.run(id, tag, now);
  });
  txn(tags);
}

function removeTags(id, tags) {
  const del = db.prepare('DELETE FROM external_save_tags WHERE save_id = ? AND tag = ?');
  const txn = db.transaction((list) => {
    for (const tag of list) del.run(id, tag);
  });
  txn(tags);
}

function touch(id, fields) {
  const allowed = ['creator_handle', 'caption', 'title', 'thumbnail_url', 'metrics', 'notes', 'status', 'metadata_error', 'manifest_id', 'transcript', 'canonical_id'];
  const sets = [];
  const vals = [];
  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      vals.push(fields[key]);
    }
  }
  if (sets.length === 0) return;
  sets.push('updated_at = ?');
  vals.push(new Date().toISOString());
  vals.push(id);
  db.prepare(`UPDATE external_saves SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

export function getHiddenTags() {
  try {
    const raw = getAppSetting(HIDDEN_TAGS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((t) => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

export function setHiddenTags({ hide = [], unhide = [] } = {}) {
  const add = normalizeTagList(hide, 'tag');
  const remove = new Set(normalizeTagList(unhide, 'tag'));
  const next = getHiddenTags().filter((tag) => !remove.has(tag));
  for (const tag of add) if (!next.includes(tag)) next.push(tag);
  next.sort();
  setAppSetting(HIDDEN_TAGS_KEY, JSON.stringify(next));
  return next;
}

function allTags() {
  return db.prepare('SELECT DISTINCT tag FROM external_save_tags ORDER BY tag ASC').all().map((r) => r.tag);
}

function parseMetrics(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function parseTranscript(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function hydrate(row) {
  if (!row) return null;
  const extra = { _videoStatus: null, _videoError: null, _localThumb: null };
  if (!row.manifest_id) return { ...row, ...extra };

  let manifest;
  try { manifest = await readManifest(row.manifest_id); }
  catch { return { ...row, ...extra, _videoStatus: 'queued' }; }

  extra._videoStatus = manifest.status || null;
  extra._videoError = manifest.error || null;
  const hero = manifest.shots?.find((s) => s.id === manifest.heroShotId) || manifest.shots?.[0];
  if (hero?.frameFile) extra._localThumb = `/media/${manifest.id}/${hero.frameFile}`;

  const patch = {};
  if (!row.creator_handle && manifest.accountUsername) patch.creator_handle = manifest.accountUsername;
  if (!row.caption && manifest.title) patch.caption = manifest.title;
  if (!row.title && manifest.title) patch.title = manifest.title;
  if (manifest.stats && !row.metrics) patch.metrics = JSON.stringify(manifest.stats);
  if (manifest.transcript?.text) {
    const stored = JSON.stringify(manifest.transcript);
    if (stored !== row.transcript) patch.transcript = stored;
  }
  const nextStatus = manifest.status === 'ready' ? 'ready' : row.status;
  if (nextStatus !== row.status) patch.status = nextStatus;
  if (Object.keys(patch).length) {
    touch(row.id, patch);
    Object.assign(row, patch);
  }
  return { ...row, ...extra };
}

function toPublic(row, { detail = false, hiddenTags = null } = {}) {
  const tags = row.tags || tagsFor(row.id);
  const transcript = row._transcript || parseTranscript(row.transcript);
  const videoStatus = row._videoStatus || (row.manifest_id ? 'queued' : null);
  let capture = 'url_only';
  if (row.status === 'ready' || videoStatus === 'ready') capture = 'full';
  else if (row.status === 'metadata' || row.metrics || row.thumbnail_url) capture = 'metadata';

  const item = {
    id: row.id,
    platform: row.platform,
    url: row.url,
    normalizedUrl: row.normalized_url,
    canonicalId: row.canonical_id,
    creatorHandle: row.creator_handle,
    caption: row.caption,
    title: row.title,
    thumbnailUrl: row._localThumb || row.thumbnail_url,
    metrics: parseMetrics(row.metrics),
    notes: row.notes || '',
    tags,
    status: row.status,
    capture,
    metadataError: row.metadata_error,
    manifestId: row.manifest_id,
    videoStatus,
    videoError: row._videoError || null,
    hasTranscript: Boolean(transcript?.text),
    hidden: hiddenTags ? tags.some((tag) => hiddenTags.includes(tag)) : false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (detail) {
    item.transcript = transcript
      ? { text: transcript.text, language: transcript.language || null, segments: transcript.segments || [] }
      : null;
  }
  return item;
}

async function present(row, opts) {
  const hydrated = await hydrate(row);
  return toPublic(hydrated, opts);
}

function findExisting(norm) {
  return rowByNormalized(norm.normalizedUrl) || rowByCanonical(norm.canonicalId);
}

/**
 * Fetch metadata through the platform queue so a reference save cannot run
 * beside another Instagram/TikTok/YouTube/X request.
 */
async function defaultFetchMetadata(url) {
  const platform = platformForUrl(url);
  if (!platform) return getVideoMetadata(url);
  let meta = null;
  await enqueue({
    key: `ref-meta:${url}`,
    platform,
    priority: 'user',
    run: async () => { meta = await getVideoMetadata(url); },
  });
  return meta;
}

async function defaultQueueDownload(saveId, url, platform) {
  const id = randomUUID();
  await initVideoDir(id);
  const manifest = {
    id,
    url,
    platform,
    title: '',
    downloadedAt: new Date().toISOString(),
    status: 'pending',
    duration: null,
    shots: [],
    heroShotId: null,
    canonicalId: null,
    normalizedUrl: null,
    accountId: null,
    accountUsername: null,
    accountDisplayName: null,
    stats: null,
    isReference: true,
    externalSaveId: saveId,
  };
  await writeManifest(id, manifest);
  // Background priority: a scouting pass must not jump ahead of a video the
  // user just added, and it stays inside the per-platform gap.
  downloadAndProcess(id, url, 0, { priority: 'background', autoTranscribe: true });
  return id;
}

function applyMetadata(row, meta) {
  const patch = { status: 'metadata', metadata_error: null };
  if (!row.creator_handle && meta.uploaderUsername) patch.creator_handle = meta.uploaderUsername;
  if (!row.caption) patch.caption = meta.description || meta.title || null;
  if (!row.title && meta.title) patch.title = meta.title;
  if (meta.thumbnailUrl) patch.thumbnail_url = meta.thumbnailUrl;
  if (meta.stats) patch.metrics = JSON.stringify(meta.stats);
  if (!row.canonical_id && meta.canonicalId) patch.canonical_id = meta.canonicalId;
  touch(row.id, patch);
  return rowById(row.id);
}

function absorbDuplicate(newId, existingId) {
  const fresh = rowById(newId);
  const tags = tagsFor(newId);
  addTags(existingId, tags);
  const existing = rowById(existingId);
  const patch = {};
  if (!existing.notes && fresh.notes) patch.notes = fresh.notes;
  if (!existing.creator_handle && fresh.creator_handle) patch.creator_handle = fresh.creator_handle;
  if (!existing.caption && fresh.caption) patch.caption = fresh.caption;
  if (!existing.title && fresh.title) patch.title = fresh.title;
  if (Object.keys(patch).length) touch(existingId, patch);
  db.prepare('DELETE FROM external_saves WHERE id = ?').run(newId);
  return rowById(existingId);
}

async function enrich(row, hooks) {
  if (!SCRAPE_PLATFORMS.has(row.platform)) {
    touch(row.id, {
      status: 'url_only',
      metadata_error: 'This platform is stored as a link only. Handle, caption, and notes are whatever was typed in.',
    });
    return rowById(row.id);
  }

  const fetchMetadata = hooks.fetchMetadata || defaultFetchMetadata;
  let meta = null;
  let metadataError = null;
  try {
    meta = await fetchMetadata(row.url);
    if (!meta) metadataError = 'Metadata fetch returned nothing. The platform may be blocking scraping, or the post is private or gone.';
  } catch (err) {
    metadataError = err.message || 'Metadata fetch failed';
  }

  if (!meta) {
    touch(row.id, { status: 'url_only', metadata_error: metadataError });
    return rowById(row.id);
  }

  let updated = applyMetadata(row, meta);
  const clash = rowByCanonical(updated.canonical_id, updated.id);
  if (clash) return absorbDuplicate(updated.id, clash.id);

  if (DOWNLOAD_PLATFORMS.has(updated.platform) && !updated.manifest_id) {
    try {
      const queueDownload = hooks.queueDownload || defaultQueueDownload;
      const manifestId = await queueDownload(updated.id, meta.webpageUrl || updated.url, updated.platform);
      touch(updated.id, { manifest_id: manifestId });
      updated = rowById(updated.id);
    } catch (err) {
      touch(updated.id, { metadata_error: `Metadata saved, but the video was not queued: ${err.message}` });
      updated = rowById(updated.id);
    }
  }
  return updated;
}

function insertRow({ norm, url, handle, caption, title, notes }) {
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO external_saves (
      id, platform, url, normalized_url, canonical_id, creator_handle, caption, title,
      notes, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'url_only', ?, ?)
  `).run(
    id, norm.platform, url, norm.normalizedUrl, norm.canonicalId,
    handle, caption, title, notes || '', now, now,
  );
  return rowById(id);
}

/**
 * Save a post by URL. A second save of the same normalised URL (or the same
 * canonical id, once one is known) returns the existing row and does not scrape again.
 * Pass refresh: true to try metadata again on an item that came back url-only.
 */
export async function saveExternalPost(input = {}, hooks = {}) {
  const norm = normalizeExternalUrl(input.url);
  const existing = findExisting(norm);
  // A plain second save is a lookup: do not scrape again and do not reject the
  // call because of unused fields.
  if (existing && !input.refresh) {
    const item = await present(existing, { detail: true, hiddenTags: getHiddenTags() });
    return { ...item, existing: true };
  }

  const handle = cleanHandle(input.creatorHandle);
  const caption = cleanText(input.caption, 'caption', CAPTION_MAX);
  const title = cleanText(input.title, 'title', 300);
  const notes = input.notes == null || input.notes === '' ? '' : (cleanText(input.notes, 'notes', NOTES_MAX) || '');
  const tags = normalizeTagList(input.tags, 'tag');

  let row = existing;
  if (!row) {
    row = insertRow({ norm, url: input.url.trim(), handle, caption, title, notes });
    if (tags.length) addTags(row.id, tags);
  } else if (input.refresh) {
    const patch = {};
    if (handle && !row.creator_handle) patch.creator_handle = handle;
    if (caption && !row.caption) patch.caption = caption;
    if (title && !row.title) patch.title = title;
    if (notes && !row.notes) patch.notes = notes;
    if (Object.keys(patch).length) touch(row.id, patch);
    if (tags.length) addTags(row.id, tags);
    row = rowById(row.id);
  }

  if (input.refresh && row.manifest_id && row.status === 'ready') {
    const item = await present(row, { detail: true, hiddenTags: getHiddenTags() });
    return { ...item, existing: true };
  }

  const createdId = row.id;
  row = await enrich(row, hooks);
  const item = await present(row, { detail: true, hiddenTags: getHiddenTags() });
  // Metadata can reveal that a short link is a post we already stored.
  return { ...item, existing: Boolean(existing) || row.id !== createdId };
}

export async function getExternalPost(id) {
  const row = rowById(id);
  if (!row) throw new ExternalSaveError('Saved post not found', 404);
  return present(row, { detail: true, hiddenTags: getHiddenTags() });
}

export async function updateExternalPost(id, input = {}) {
  const row = rowById(id);
  if (!row) throw new ExternalSaveError('Saved post not found', 404);
  const patch = {};
  if (input.notes !== undefined) {
    if (input.notes !== null && typeof input.notes !== 'string') throw new ExternalSaveError('notes must be a string');
    const notes = input.notes == null ? '' : input.notes;
    if (notes.length > NOTES_MAX) throw new ExternalSaveError('notes is too long');
    patch.notes = notes;
  }
  if (input.creatorHandle !== undefined) patch.creator_handle = cleanHandle(input.creatorHandle);
  if (input.caption !== undefined) patch.caption = cleanText(input.caption, 'caption', CAPTION_MAX);
  if (input.title !== undefined) patch.title = cleanText(input.title, 'title', 300);
  if (Object.keys(patch).length) touch(id, patch);
  return getExternalPost(id);
}

export async function tagExternalPost(id, { add, remove } = {}) {
  const row = rowById(id);
  if (!row) throw new ExternalSaveError('Saved post not found', 404);
  const toAdd = normalizeTagList(add, 'tag');
  const toRemove = normalizeTagList(remove, 'tag');
  if (toAdd.length === 0 && toRemove.length === 0) throw new ExternalSaveError('Provide tags to add or remove');
  if (toRemove.length) removeTags(id, toRemove);
  if (toAdd.length) addTags(id, toAdd);
  return getExternalPost(id);
}

function hiddenFromMain(tags, hiddenTags, { tag, includeHidden }) {
  if (includeHidden || tag) return false;
  return tags.some((t) => hiddenTags.includes(t));
}

export async function listExternalPosts({ tag, platform, includeHidden = false, limit = 50, hardCap = 200 } = {}) {
  const hiddenTags = getHiddenTags();
  const normalizedTag = tag ? normalizeTag(tag) : null;
  if (tag && !normalizedTag) throw new ExternalSaveError(`Invalid tag "${tag}"`);
  const params = [];
  let sql = 'SELECT * FROM external_saves WHERE 1=1';
  if (normalizedTag) {
    sql += ' AND id IN (SELECT save_id FROM external_save_tags WHERE tag = ?)';
    params.push(normalizedTag);
  }
  if (platform) {
    sql += ' AND platform = ?';
    params.push(String(platform).toLowerCase());
  }
  sql += ' ORDER BY created_at DESC';
  const cap = Math.min(Math.max(Number(limit) || 50, 1), hardCap);
  const rows = db.prepare(sql).all(...params);
  const tagMap = tagsForMany(rows.map((r) => r.id));

  const matched = [];
  let hiddenCount = 0;
  for (const row of rows) {
    const tags = tagMap.get(row.id) || [];
    if (hiddenFromMain(tags, hiddenTags, { tag: normalizedTag, includeHidden })) {
      hiddenCount += 1;
      continue;
    }
    matched.push({ ...row, tags });
  }

  const items = [];
  for (const row of matched.slice(0, cap)) items.push(await present(row, { hiddenTags }));
  return { items, hiddenTags, hiddenCount, tags: allTags() };
}

export async function searchExternalPosts({ query, tag, includeHidden = false, limit = 50 } = {}) {
  if (typeof query !== 'string' || !query.trim()) throw new ExternalSaveError('query is required');
  const q = query.trim().toLowerCase();
  const listed = await listExternalPosts({ tag, includeHidden: true, limit: 1000, hardCap: 1000 });
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const items = [];
  let hiddenCount = 0;
  for (const item of listed.items) {
    const transcript = item.hasTranscript ? (await transcriptText(item.id)) : '';
    const haystack = [item.caption, item.notes, item.creatorHandle, item.title, item.url, item.normalizedUrl, transcript, ...(item.tags || [])]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
    if (!haystack.includes(q)) continue;
    const hidden = item.tags.some((t) => listed.hiddenTags.includes(t));
    if (hidden && !includeHidden && !tag) {
      hiddenCount += 1;
      continue;
    }
    const idx = haystack.indexOf(q);
    const snippet = haystack.slice(Math.max(0, idx - 60), idx + q.length + 60).trim();
    items.push({ ...item, hidden, snippet });
    if (items.length >= cap) break;
  }
  return { items, hiddenTags: listed.hiddenTags, hiddenCount, tags: listed.tags };
}

async function transcriptText(id) {
  const row = rowById(id);
  const parsed = parseTranscript(row?.transcript);
  return parsed?.text || '';
}
