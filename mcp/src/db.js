import Database from 'better-sqlite3';
import { join } from 'path';
import { enrichMediaMetrics } from './igInsights.js';

const DB_PATH = process.env.DB_PATH || join(process.cwd(), 'data', 'db.sqlite');

// Opened on first use and retried on every call until it works: the database is
// created by the backend, so on a fresh volume (or if this container wins the
// start race) it may not exist yet. Failing a single request beats crash-looping.
let handle = null;
const db = {
  prepare(sql) {
    handle ??= new Database(DB_PATH, { readonly: true });
    return handle.prepare(sql);
  },
};

const MEDIA_SORT_METRICS = new Set([
  'reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions',
  'follows', 'profile_visits', 'reposts', 'ig_reels_avg_watch_time',
  'ig_reels_video_view_total_time', 'reels_skip_rate',
  'ig_reels_avg_watch_time_seconds', 'ig_reels_video_view_total_time_seconds',
  'ig_reels_avg_watch_time_ms', 'ig_reels_video_view_total_time_ms',
]);

const SORT_JSON_KEY = {
  ig_reels_avg_watch_time_seconds: 'ig_reels_avg_watch_time',
  ig_reels_avg_watch_time_ms: 'ig_reels_avg_watch_time',
  ig_reels_video_view_total_time_seconds: 'ig_reels_video_view_total_time',
  ig_reels_video_view_total_time_ms: 'ig_reels_video_view_total_time',
};

export function listMediaWithLatestInsights({ sortBy, order = 'desc', mediaType, dateFrom, dateTo, limit } = {}) {
  const params = [];
  let sql = `
    SELECT m.*, latest.metrics AS latest_metrics, latest.fetched_at AS latest_fetched_at
    FROM ig_media m
    LEFT JOIN (
      SELECT i1.media_id, i1.metrics, i1.fetched_at
      FROM ig_media_insights i1
      WHERE i1.fetched_at = (SELECT MAX(i2.fetched_at) FROM ig_media_insights i2 WHERE i2.media_id = i1.media_id)
    ) latest ON latest.media_id = m.id
    WHERE 1=1
  `;
  if (mediaType) { sql += ' AND m.media_type = ?'; params.push(mediaType); }
  if (dateFrom) { sql += ' AND m.posted_at >= ?'; params.push(dateFrom); }
  if (dateTo) { sql += ' AND m.posted_at <= ?'; params.push(dateTo); }

  const dir = order === 'asc' ? 'ASC' : 'DESC';
  if (sortBy && MEDIA_SORT_METRICS.has(sortBy)) {
    const key = SORT_JSON_KEY[sortBy] || sortBy;
    sql += ` ORDER BY json_extract(latest.metrics, '$.${key}') ${dir}`;
  } else {
    sql += ` ORDER BY m.posted_at ${dir}`;
  }
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }

  return db.prepare(sql).all(...params).map((row) => ({
    id: row.id,
    permalink: row.permalink,
    caption: row.caption,
    mediaType: row.media_type,
    mediaProductType: row.media_product_type,
    postedAt: row.posted_at,
    manifestId: row.manifest_id,
    durationSeconds: row.duration_seconds ?? null,
    thumbnailUrl: row.thumbnail_url || null,
    coverFile: row.thumbnail_path || null,
    commentsError: row.comments_error || null,
    latestMetrics: row.latest_metrics ? enrichMediaMetrics(JSON.parse(row.latest_metrics)) : null,
    latestFetchedAt: row.latest_fetched_at || null,
  }));
}

export function getMedia(id) {
  return db.prepare('SELECT * FROM ig_media WHERE id = ?').get(id);
}

export function getMediaInsightHistory(mediaId) {
  return db.prepare('SELECT * FROM ig_media_insights WHERE media_id = ? ORDER BY fetched_at ASC')
    .all(mediaId)
    .map((r) => {
      let missed = [];
      if (r.missed_checkpoints) {
        try { missed = JSON.parse(r.missed_checkpoints); } catch { missed = []; }
      }
      return {
        fetchedAt: r.fetched_at,
        checkpoint: r.checkpoint || null,
        missedCheckpoints: missed,
        late: !!r.checkpoint_late,
        metrics: enrichMediaMetrics(JSON.parse(r.metrics)),
      };
    });
}

export function listComments(mediaId) {
  return db.prepare(`
    SELECT id, parent_id, username, text, like_count, commented_at
    FROM ig_comments WHERE media_id = ? ORDER BY commented_at ASC
  `).all(mediaId).map((r) => ({
    id: r.id,
    parentId: r.parent_id,
    username: r.username,
    text: r.text,
    likeCount: r.like_count,
    commentedAt: r.commented_at,
  }));
}

export function listAllMediaWithManifests() {
  return db.prepare('SELECT id, manifest_id, permalink, caption, posted_at FROM ig_media WHERE manifest_id IS NOT NULL').all();
}

export function listAccountInsights({ dateFrom, dateTo } = {}) {
  const params = [];
  let sql = 'SELECT * FROM ig_account_insights WHERE 1=1';
  if (dateFrom) { sql += ' AND fetched_at >= ?'; params.push(dateFrom); }
  if (dateTo) { sql += ' AND fetched_at <= ?'; params.push(dateTo); }
  sql += ' ORDER BY fetched_at ASC';
  return db.prepare(sql).all(...params).map((r) => ({
    fetchedAt: r.fetched_at,
    // periodEnd is set on daily rows (one UTC day). Older rows from before
    // daily history have no periodEnd; their metrics are whatever that fetch
    // returned, which used to be a multi-day total.
    periodEnd: r.period_end || null,
    recordedAt: r.recorded_at || null,
    metrics: JSON.parse(r.metrics),
  }));
}

export default db;
