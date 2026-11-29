// Pure helpers for Instagram insight snapshots. No I/O.
//
// The Graph API returns lifetime totals for a media object (period is forced to
// "lifetime"), so a retention curve and historical +1h/+3h values cannot be
// fetched after the fact. We poll on a schedule and store each response.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// How long a post keeps receiving scheduled snapshots after it is published.
export const SNAPSHOT_WINDOW_MS = 60 * DAY;
// One extra day so the +60d point can still be captured if the timer is late.
const SNAPSHOT_GRACE_MS = 36 * HOUR;
// A checkpoint is "on time" when the fetch lands within this long after it.
const ON_TIME_MS = 20 * 60 * 1000;

export const FIXED_MILESTONES = [
  { id: '+1h', offsetMs: 1 * HOUR },
  { id: '+3h', offsetMs: 3 * HOUR },
  { id: '+12h', offsetMs: 12 * HOUR },
  { id: '+24h', offsetMs: 24 * HOUR },
  { id: '+48h', offsetMs: 48 * HOUR },
];

// Milestones whose offset is <= horizonMs (the post's age, capped at the window).
export function milestonesUpTo(horizonMs) {
  const list = FIXED_MILESTONES.filter((m) => m.offsetMs <= horizonMs);
  const lastDay = Math.floor(Math.min(horizonMs, SNAPSHOT_WINDOW_MS) / DAY);
  for (let day = 3; day <= lastDay; day++) {
    list.push({ id: `+${day}d`, offsetMs: day * DAY });
  }
  return list;
}

function snapshotTime(snapshot) {
  const t = new Date(snapshot.fetchedAt || snapshot.fetched_at).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Decide whether a post needs another insight fetch.
 * Returns null when nothing is due.
 * `missed` lists earlier checkpoints this single fetch cannot reconstruct:
 * the API only has the lifetime total as of now, not the value at +1h.
 */
export function nextSnapshotPlan({ postedAt, snapshots = [], now = Date.now(), windowMs = SNAPSHOT_WINDOW_MS } = {}) {
  const posted = new Date(postedAt).getTime();
  if (!postedAt || Number.isNaN(posted) || now < posted) return null;
  const age = now - posted;
  if (age > windowMs + SNAPSHOT_GRACE_MS) return null;

  const elapsed = milestonesUpTo(Math.min(age, windowMs)).filter((m) => posted + m.offsetMs <= now);
  const covered = (m) => snapshots.some((s) => snapshotTime(s) >= posted + m.offsetMs - 1000);

  if (snapshots.length === 0) {
    if (elapsed.length === 0) return { checkpoint: 'initial', missed: [], late: false };
    const latest = elapsed[elapsed.length - 1];
    return {
      checkpoint: latest.id,
      missed: elapsed.slice(0, -1).map((m) => m.id),
      late: now - (posted + latest.offsetMs) > ON_TIME_MS,
    };
  }

  const uncovered = elapsed.filter((m) => !covered(m));
  if (uncovered.length === 0) return null;
  const latest = uncovered[uncovered.length - 1];
  return {
    checkpoint: latest.id,
    missed: uncovered.slice(0, -1).map((m) => m.id),
    late: now - (posted + latest.offsetMs) > ON_TIME_MS,
  };
}

// Meta's reference does not name a unit. Measured values are milliseconds
// (a typical Reel is a few thousand, not a few seconds). The raw keys stay
// milliseconds so existing snapshots and sorts keep their meaning.
export function enrichMediaMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return metrics;
  const out = { ...metrics };
  const avg = asNumber(out.ig_reels_avg_watch_time);
  if (avg != null) {
    out.ig_reels_avg_watch_time_ms = avg;
    out.ig_reels_avg_watch_time_seconds = round3(avg / 1000);
  }
  const total = asNumber(out.ig_reels_video_view_total_time);
  if (total != null) {
    out.ig_reels_video_view_total_time_ms = total;
    out.ig_reels_video_view_total_time_seconds = round3(total / 1000);
  }
  return out;
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

// --- Account-insight day keys -------------------------------------------------

// Meta day buckets end at `end_time`. Using end_time - 1s puts an exact UTC
// midnight on the previous date and leaves a non-midnight end (common when the
// account timezone is not UTC) on the UTC date of that timestamp.
export function dayKeyFromEndTime(endTime) {
  if (!endTime) return null;
  const t = new Date(endTime).getTime();
  if (Number.isNaN(t)) return String(endTime).slice(0, 10);
  return new Date(t - 1000).toISOString().slice(0, 10);
}

export function utcDayRange(day) {
  const sinceMs = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(sinceMs)) throw new Error(`Bad day: ${day}`);
  return {
    since: Math.floor(sinceMs / 1000),
    until: Math.floor((sinceMs + DAY) / 1000),
  };
}

export function addUtcDays(day, n) {
  const t = Date.parse(`${day}T00:00:00.000Z`) + n * DAY;
  return new Date(t).toISOString().slice(0, 10);
}

export function yesterdayUtc(now = Date.now()) {
  return new Date(now - DAY).toISOString().slice(0, 10);
}

// Media insights are documented as stored for 2 years. Account insights do not
// publish a longer window. Walk back this far, and stop earlier if the API
// rejects the range. ANALYTICS_MIN_DATE, when set, is a higher floor.
export const ACCOUNT_HISTORY_DAYS = 730;
export const EMPTY_DAY_STOP = 14;

export function accountHistoryFloorDay(now = Date.now(), minDate = process.env.ANALYTICS_MIN_DATE) {
  const apiFloor = new Date(now - ACCOUNT_HISTORY_DAYS * DAY).toISOString().slice(0, 10);
  if (!minDate) return apiFloor;
  const min = String(minDate).slice(0, 10);
  return min > apiFloor ? min : apiFloor;
}

export function isAccountRangeError(err) {
  const msg = `${err?.message || ''}`;
  return /since and until|time range|must be within the last|older than|not support a range|for the last \d+ days/i.test(msg);
}

/**
 * Fold Graph total_value payloads into the flat object we store per day.
 * Omitted keys are left unset so a later merge does not wipe a previous value.
 */
export function buildDayMetrics({ totals, followSplit, productSplit, follows, followersCount } = {}) {
  const metrics = {};
  copyTotal(metrics, 'reach', totals?.reach);
  copyTotal(metrics, 'views', totals?.views);
  copyTotal(metrics, 'accounts_engaged', totals?.accounts_engaged);

  // Split calls also carry the total. Prefer an explicit totals figure when we
  // have one; otherwise fill it from the breakdown request.
  if (metrics.reach == null) copyTotal(metrics, 'reach', followSplit?.reach || productSplit?.reach);
  if (metrics.views == null) copyTotal(metrics, 'views', followSplit?.views || productSplit?.views);

  const reachFollow = breakdownMap(followSplit?.reach, ['follow_type', 'follower_type']);
  const viewsFollow = breakdownMap(followSplit?.views, ['follow_type', 'follower_type']);
  const reachProduct = breakdownMap(productSplit?.reach, ['media_product_type']);
  const viewsProduct = breakdownMap(productSplit?.views, ['media_product_type']);
  const followType = breakdownMap(follows?.follows_and_unfollows, ['follow_type']);

  if (reachFollow) metrics.reach_by_follow_type = reachFollow;
  if (viewsFollow) metrics.views_by_follow_type = viewsFollow;
  if (reachProduct) metrics.reach_by_media_product_type = reachProduct;
  if (viewsProduct) metrics.views_by_media_product_type = viewsProduct;
  if (followType) metrics.follows_and_unfollows_by_follow_type = followType;
  if (follows?.follows_and_unfollows && asNumber(follows.follows_and_unfollows.value) != null) {
    metrics.follows_and_unfollows = follows.follows_and_unfollows.value;
  }
  if (asNumber(followersCount) != null) metrics.followers_count = asNumber(followersCount);
  return metrics;
}

function copyTotal(target, key, row) {
  const n = asNumber(row?.value);
  if (n != null) target[key] = n;
}

function breakdownMap(row, names) {
  if (!row?.breakdowns) return null;
  for (const name of names) {
    const map = row.breakdowns[name];
    if (map && Object.keys(map).length > 0) return map;
  }
  // A single unnamed map still counts.
  const keys = Object.keys(row.breakdowns);
  if (keys.length === 1 && Object.keys(row.breakdowns[keys[0]]).length > 0) return row.breakdowns[keys[0]];
  return null;
}

export function dayHasMetrics(metrics) {
  return metrics && Object.keys(metrics).length > 0;
}

/**
 * Parse a Graph insights payload into { metricName: { value, breakdowns } }.
 * Works for total_value responses. Time series is handled separately.
 */
export function parseTotalValuePayload(data) {
  const out = {};
  for (const item of data?.data || []) {
    const breakdowns = {};
    for (const b of item.total_value?.breakdowns || []) {
      const dim = (b.dimension_keys || ['value']).join('+');
      const map = {};
      for (const r of b.results || []) {
        const key = (r.dimension_values || []).join('|');
        if (!key) continue;
        map[key] = r.value;
      }
      if (Object.keys(map).length > 0) breakdowns[dim] = map;
    }
    const value = item.total_value?.value ?? item.values?.[0]?.value ?? null;
    out[item.name] = { value, breakdowns };
  }
  return out;
}

export function parseTimeSeriesPayload(data) {
  const out = {};
  for (const item of data?.data || []) {
    out[item.name] = (item.values || [])
      .filter((v) => v && v.end_time)
      .map((v) => ({ endTime: v.end_time, value: v.value }));
  }
  return out;
}

export const COMMENTS_PERMISSION_NOTE =
  'Comments are unavailable: the stored Facebook token does not include instagram_manage_comments. '
  + 'Reconnect Instagram from My Content so the new scope is granted. Insights keep syncing without it. '
  + 'The comments edge returns organic comments only (not comments on ads).';

// Image posts have no thumbnail_url. Video covers use thumbnail_url.
// media_url on a video is the video file itself, so it is not a cover.
export function coverSourceUrl(media) {
  if (!media) return null;
  if (media.thumbnail_url) return media.thumbnail_url;
  if (media.media_type === 'IMAGE' && media.media_url) return media.media_url;
  return null;
}
