import { randomUUID } from 'crypto';
import {
  getMetaConnection,
  upsertMetaConnection,
  setMetaTokenError,
  upsertIgMedia,
  setIgMediaManifestId,
  setIgMediaDuration,
  setIgMediaThumbnailPath,
  markThumbnailChecked,
  insertMediaInsightSnapshot,
  listAllIgMediaIds,
  listRecentIgMedia,
  listSnapshotMarkers,
  listMediaNeedingCovers,
  listMediaNeedingComments,
  listMediaMissingDuration,
  replaceMediaComments,
  setMediaCommentsError,
  markAllCommentsBlocked,
  getSyncState,
  setSyncState,
} from './db.js';
import { canonicalizeUrl } from './canonicalize.js';
import { listManifests, initVideoDir, writeManifest, readManifest } from './storage.js';
import { downloadAndProcess } from './pipeline.js';
import {
  listMedia,
  getMediaInsights,
  getMediaFields,
  listMediaComments,
  refreshLongLivedToken,
  isAuthError,
  isCommentsPermissionError,
} from './metaGraph.js';
import { nextSnapshotPlan, SNAPSHOT_WINDOW_MS, coverSourceUrl, COMMENTS_PERMISSION_NOTE } from './igInsights.js';
import { syncAccountInsights } from './accountInsightsSync.js';
import { persistRemoteCover } from './covers.js';

const RECONNECT_MESSAGE = 'Instagram connection expired — click Reconnect to log in to Facebook again.';

function handleAuthFailure(err) {
  if (!isAuthError(err)) return false;
  setMetaTokenError(err.message);
  console.error('[metaSync] Meta rejected the stored token:', err.message);
  return true;
}

// In-memory job store, mirrors the pattern in routes/accounts.js
const syncJobs = new Map();

// Only one sync touches the Graph API at a time. A scheduled pass does not
// queue behind a long one — the next tick tries again.
let syncDepth = 0;
let syncGate = Promise.resolve();

export function getSyncJob(jobId) {
  return syncJobs.get(jobId);
}

export function startMetaSync({ full = false, maxAgeDays = null } = {}) {
  const jobId = randomUUID();
  const job = {
    status: 'running',
    phase: 'listing',
    total: 0,
    done: 0,
    queued: 0,
    skipped: 0,
    error: null,
    cancelled: false,
    startedAt: new Date().toISOString(),
  };
  syncJobs.set(jobId, job);
  runMetaSync(job, { full, maxAgeDays }).catch((err) => {
    job.status = 'error';
    job.error = handleAuthFailure(err) ? RECONNECT_MESSAGE : err.message;
    console.error('[metaSync] job failed:', err.message);
  });
  return jobId;
}

export async function runMetaSync(job, options = {}) {
  if (options.scheduled && syncDepth > 0) {
    job.status = 'skipped';
    job.phase = 'done';
    return;
  }
  syncDepth++;
  const prev = syncGate;
  let release;
  syncGate = new Promise((resolve) => { release = resolve; });
  try {
    await prev;
    await runMetaSyncBody(job, options);
  } finally {
    syncDepth--;
    release();
  }
}

async function runMetaSyncBody(job, { full = false, maxAgeDays = null, refreshAccountDays = 3, accountBackfillDays = 3 } = {}) {
  const conn = getMetaConnection();
  if (!conn || !conn.access_token) {
    job.status = 'error';
    job.error = 'Not connected to Meta';
    return;
  }

  const knownIds = listAllIgMediaIds(conn.account_id);
  const manifests = await listManifests();
  const manifestByCanonicalId = new Map(manifests.map((m) => [m.canonicalId, m]).filter(([k]) => k));

  // Incremental runs (full=false) are meant to fetch "what's new since last time" — but if
  // there's no known media yet (e.g. first run right after connecting), the "stop at a known
  // id" condition never triggers and the loop would otherwise page through the ENTIRE history
  // unbounded. Default incremental runs to a 60-day lookback unless the caller is explicit.
  // A genuine full historical backfill must pass full=true deliberately.
  const effectiveMaxAgeDays = maxAgeDays ?? (full ? null : 60);
  const relativeCutoffMs = effectiveMaxAgeDays ? Date.now() - effectiveMaxAgeDays * 24 * 60 * 60 * 1000 : null;

  // ANALYTICS_MIN_DATE is a hard, absolute floor — never pull anything posted before this
  // date, even on an explicit full=true backfill. Whichever cutoff is more recent wins.
  const absoluteFloorMs = process.env.ANALYTICS_MIN_DATE ? new Date(process.env.ANALYTICS_MIN_DATE).getTime() : null;
  const candidates = [relativeCutoffMs, absoluteFloorMs].filter((v) => v != null);
  const cutoffMs = candidates.length > 0 ? Math.max(...candidates) : null;

  job.phase = 'listing';
  const allMedia = [];
  let after;
  let hitKnown = false;
  let hitCutoff = false;
  do {
    const { media, nextAfter } = await listMedia(conn.ig_user_id, conn.access_token, after);
    for (const m of media) {
      if (cutoffMs && m.timestamp && new Date(m.timestamp).getTime() < cutoffMs) {
        hitCutoff = true;
        continue; // older than the requested window — skip, and stop paging further back
      }
      allMedia.push(m);
      if (!full && knownIds.has(m.id)) hitKnown = true;
    }
    after = nextAfter;
    // Incremental runs stop paging once we reach media we've already seen — we still
    // process the page we're on (new posts, fresh cover URLs) but don't fetch further back.
    // Insight checkpoints for older posts are taken from the database, not from this page.
  } while (after && (full || !hitKnown) && !hitCutoff);

  job.total = allMedia.length;
  job.phase = 'syncing';

  for (const media of allMedia) {
    if (job.cancelled) break;

    const isNew = !knownIds.has(media.id);
    const postedAt = media.timestamp || null;

    let manifestId = null;
    if (isNew && media.permalink) {
      const canonical = canonicalizeUrl(media.permalink);
      const existingManifest = canonical ? manifestByCanonicalId.get(canonical.canonicalId) : null;
      if (existingManifest) {
        manifestId = existingManifest.id;
      } else {
        manifestId = randomUUID();
        await initVideoDir(manifestId);
        await writeManifest(manifestId, {
          id: manifestId,
          url: media.permalink,
          platform: 'instagram',
          title: (media.caption || '').slice(0, 200),
          downloadedAt: new Date().toISOString(),
          status: 'pending',
          duration: null,
          shots: [],
          heroShotId: null,
          canonicalId: canonical?.canonicalId || null,
          normalizedUrl: canonical?.normalizedUrl || null,
          accountId: conn.account_id,
          accountUsername: conn.ig_username,
          accountDisplayName: conn.ig_username,
          stats: null,
          isAccountPull: true,
          isOwnContent: true,
        });
        downloadAndProcess(manifestId, media.permalink, 0, { autoTranscribe: true }); // fire and forget
      }
    }

    upsertIgMedia({
      id: media.id,
      account_id: conn.account_id,
      manifest_id: manifestId,
      permalink: media.permalink,
      caption: media.caption,
      media_type: media.media_type,
      media_product_type: media.media_product_type,
      posted_at: postedAt,
      thumbnail_url: coverSourceUrl(media),
    });
    if (manifestId) setIgMediaManifestId(media.id, manifestId);

    // First observation only. Later checkpoints are taken by captureDueSnapshots,
    // which looks at every post in the window, not just this page of the feed.
    if (isNew && media.media_product_type !== 'CAROUSEL_ALBUM') {
      await takeSnapshot(media.id, media.media_product_type, postedAt, [], conn.access_token);
    }

    if (isNew) job.queued++;
    else job.skipped++;
    job.done++;
  }

  try {
    await captureDueSnapshots(conn, { limit: 20 });
    await backfillDurationsFromManifests(30);
    await persistMissingCovers(conn, 10);
    await syncMissingComments(conn, 8);
    const refreshDays = refreshAccountDays;
    const backfillDays = accountBackfillDays;
    if (refreshDays > 0 || backfillDays > 0) {
      await syncAccountInsights(conn, { refreshRecentDays: refreshDays, backfillDays });
    }
  } catch (err) {
    if (handleAuthFailure(err)) {
      job.status = 'error';
      job.error = RECONNECT_MESSAGE;
      return;
    }
    console.warn('[metaSync] post-sync insight pass failed:', err.message);
  }

  // A sync that got this far had a working token.
  if (conn.token_error) setMetaTokenError(null);

  job.phase = 'done';
  job.status = job.cancelled ? 'cancelled' : 'done';
}

export function cancelMetaSync(jobId) {
  const job = syncJobs.get(jobId);
  if (!job) return false;
  job.cancelled = true;
  return true;
}

async function maybeRefreshToken() {
  const conn = getMetaConnection();
  if (!conn || !conn.access_token || !conn.token_expires_at) return;
  const expiresInMs = new Date(conn.token_expires_at).getTime() - Date.now();
  if (expiresInMs < 7 * 24 * 60 * 60 * 1000) {
    try {
      const { accessToken, expiresAt } = await refreshLongLivedToken(conn.access_token);
      upsertMetaConnection({ ...conn, access_token: accessToken, token_expires_at: expiresAt });
      console.log('[metaSync] refreshed long-lived access token');
    } catch (err) {
      if (!handleAuthFailure(err)) console.error('[metaSync] token refresh failed:', err.message);
    }
  }
}

let refreshTimer = null;
let snapshotTimer = null;

function blankJob() {
  return {
    status: 'running', phase: 'listing', total: 0, done: 0, queued: 0, skipped: 0,
    error: null, cancelled: false, startedAt: new Date().toISOString(),
  };
}

export function scheduleMetaRefresh() {
  const daily = async () => {
    const conn = getMetaConnection();
    if (!conn || !conn.access_token) return;
    await maybeRefreshToken();
    const job = blankJob();
    try {
      // Refresh the last few account days (insights lag up to 48h) and keep
      // walking the historical backfill. Per-post checkpoints run here too.
      await runMetaSync(job, { full: false, scheduled: true, refreshAccountDays: 3, accountBackfillDays: 3 });
      console.log(`[metaSync] daily refresh ${job.status} — ${job.queued} new, ${job.skipped} already known`);
    } catch (err) {
      if (!handleAuthFailure(err)) console.error('[metaSync] daily refresh failed:', err.message);
    }
  };

  // Discover new posts often enough to hit +1h / +3h, and continue the
  // account-insight backfill. No cron: this is a timer in the API process.
  const tick = async () => {
    const conn = getMetaConnection();
    if (!conn || !conn.access_token) return;
    const job = blankJob();
    try {
      await runMetaSync(job, { full: false, scheduled: true, refreshAccountDays: 0, accountBackfillDays: backfillDaysPerTick() });
      if (job.status !== 'skipped') {
        console.log(`[metaSync] insight tick ${job.status} — ${job.queued} new`);
      }
    } catch (err) {
      if (!handleAuthFailure(err)) console.error('[metaSync] insight tick failed:', err.message);
    }
  };

  setTimeout(daily, 60 * 1000);
  refreshTimer = setInterval(daily, 24 * 60 * 60 * 1000);
  setTimeout(tick, 90 * 1000);
  snapshotTimer = setInterval(tick, snapshotIntervalMs());
}

function snapshotIntervalMs() {
  const minutes = Number(process.env.INSIGHT_SNAPSHOT_INTERVAL_MINUTES || 15);
  if (!Number.isFinite(minutes) || minutes < 1) return 15 * 60 * 1000;
  return minutes * 60 * 1000;
}

function backfillDaysPerTick() {
  const n = Number(process.env.ACCOUNT_INSIGHTS_DAYS_PER_TICK || 3);
  if (!Number.isFinite(n) || n < 0) return 3;
  return Math.floor(n);
}

export function stopMetaRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if (snapshotTimer) clearInterval(snapshotTimer);
}

const INSIGHT_LAG_MS = 48 * 60 * 60 * 1000;

// { called, stored } — called means a Graph request was made. Empty responses
// inside the 48h lag window are not stored, so the checkpoint is retried later.
// After that, an empty response is stored so we don't call again every tick.
async function takeSnapshot(mediaId, mediaProductType, postedAt, snapshots, token) {
  if (mediaProductType === 'CAROUSEL_ALBUM') return { called: false, stored: false };
  const plan = nextSnapshotPlan({ postedAt, snapshots, now: Date.now(), windowMs: SNAPSHOT_WINDOW_MS });
  if (!plan) return { called: false, stored: false };
  const metrics = await getMediaInsights(mediaId, mediaProductType, token);
  if (!metrics) {
    const age = postedAt ? Date.now() - new Date(postedAt).getTime() : INSIGHT_LAG_MS + 1;
    if (age > INSIGHT_LAG_MS) {
      insertMediaInsightSnapshot(mediaId, {
        insights_unavailable: true,
        insights_note: 'The Graph API returned no insight values for this post at this checkpoint. Stories expire after 24 hours; other empties are a lag (up to 48h) or an unsupported metric.',
      }, { checkpoint: plan.checkpoint, missed: plan.missed, late: plan.late });
    }
    return { called: true, stored: false };
  }
  insertMediaInsightSnapshot(mediaId, metrics, {
    checkpoint: plan.checkpoint,
    missed: plan.missed,
    late: plan.late,
  });
  return { called: true, stored: true };
}

// Posts due for +1h/+3h/+12h/+24h/+48h/daily. Newest first, so a fresh Reel's
// early checkpoints are not stuck behind a backlog of older daily points.
export async function captureDueSnapshots(conn, { limit = 20 } = {}) {
  const since = new Date(Date.now() - SNAPSHOT_WINDOW_MS).toISOString();
  const media = listRecentIgMedia(since);
  const markers = listSnapshotMarkers(since);
  const byMedia = new Map();
  for (const row of markers) {
    const list = byMedia.get(row.mediaId) || [];
    list.push({ fetchedAt: row.fetchedAt, checkpoint: row.checkpoint });
    byMedia.set(row.mediaId, list);
  }
  let taken = 0;
  let calls = 0;
  for (const item of media) {
    if (calls >= limit) break;
    if (item.media_product_type === 'CAROUSEL_ALBUM') continue;
    const result = await takeSnapshot(
      item.id,
      item.media_product_type,
      item.posted_at,
      byMedia.get(item.id) || [],
      conn.access_token,
    );
    if (result.called) calls++;
    if (result.stored) taken++;
  }
  if (taken > 0) console.log(`[metaSync] stored ${taken} insight checkpoint(s)`);
  return taken;
}

async function backfillDurationsFromManifests(limit) {
  const rows = listMediaMissingDuration(limit);
  for (const row of rows) {
    try {
      const manifest = await readManifest(row.manifest_id);
      if (manifest?.duration != null) setIgMediaDuration(row.id, manifest.duration);
    } catch { /* not on disk */ }
  }
}

// Refresh CDN URLs in a batch, then save a local copy. URLs expire; the file does not.
export async function persistMissingCovers(conn, limit = 10) {
  const olderThan = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const rows = listMediaNeedingCovers(limit, olderThan);
  if (rows.length === 0) return 0;
  let fields = {};
  try {
    fields = await getMediaFields(rows.map((r) => r.id), conn.access_token);
  } catch (err) {
    if (isAuthError(err)) throw err;
    console.warn('[metaSync] cover field refresh failed:', err.message);
    fields = {};
  }
  let saved = 0;
  for (const row of rows) {
    const remote = fields[row.id] || {};
    const url = coverSourceUrl({
      thumbnail_url: remote.thumbnail_url || row.thumbnail_url,
      media_url: remote.media_url,
      media_type: remote.media_type || row.media_type,
    });
    if (!url) {
      markThumbnailChecked(row.id);
      continue;
    }
    try {
      const path = await persistRemoteCover(row.id, url);
      if (path) {
        setIgMediaThumbnailPath(row.id, path);
        saved++;
      } else {
        markThumbnailChecked(row.id);
      }
    } catch (err) {
      markThumbnailChecked(row.id);
      console.warn(`[metaSync] cover for ${row.id} not saved: ${err.message}`);
    }
  }
  if (saved > 0) console.log(`[metaSync] saved ${saved} cover file(s)`);
  return saved;
}

export async function syncMissingComments(conn, limit = 8) {
  if (getSyncState('comments_blocked') === '1') return 0;
  const olderThan = new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString();
  const rows = listMediaNeedingComments(limit, olderThan);
  let synced = 0;
  for (const row of rows) {
    try {
      const comments = await listMediaComments(row.id, conn.access_token);
      replaceMediaComments(row.id, comments);
      synced++;
    } catch (err) {
      if (isAuthError(err)) throw err;
      if (isCommentsPermissionError(err)) {
        setSyncState('comments_blocked', '1');
        markAllCommentsBlocked(COMMENTS_PERMISSION_NOTE);
        console.warn('[metaSync] comment text needs instagram_manage_comments — reconnect Instagram');
        return synced;
      }
      setMediaCommentsError(row.id, `Comment fetch failed: ${err.message}`);
    }
  }
  return synced;
}
