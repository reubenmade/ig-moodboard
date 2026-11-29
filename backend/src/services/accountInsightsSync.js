import {
  getAccountInsightsTotal,
  getFollowerCountSeries,
  getAccountProfile,
  isAuthError,
  parseUnsupportedMetrics,
} from './metaGraph.js';
import { getSyncState, setSyncState, upsertAccountInsightDay } from './db.js';
import {
  accountHistoryFloorDay,
  addUtcDays,
  yesterdayUtc,
  utcDayRange,
  dayKeyFromEndTime,
  isAccountRangeError,
  buildDayMetrics,
  dayHasMetrics,
  EMPTY_DAY_STOP,
} from './igInsights.js';

const STATE_BEFORE = 'account_backfill_before';
const STATE_DONE = 'account_backfill_done';
const STATE_REASON = 'account_backfill_stop_reason';
const STATE_EMPTY = 'account_backfill_empty_streak';

async function totalOrSplit(igUserId, token, { metrics, since, until, breakdown }) {
  try {
    return await getAccountInsightsTotal(igUserId, token, { metrics, since, until, breakdown });
  } catch (err) {
    if (isAuthError(err) || isAccountRangeError(err)) throw err;
    const bad = parseUnsupportedMetrics(err.message || '');
    const remaining = bad.length ? metrics.filter((m) => !bad.includes(m)) : [];
    // A bad breakdown fails the whole batch with a generic error and no metric
    // names. Fall back to one metric at a time so one unsupported metric
    // doesn't drop the others.
    const tryMetrics = remaining.length ? remaining : metrics;
    if (tryMetrics.length === metrics.length && !bad.length && metrics.length === 1) throw err;
    const out = {};
    for (const metric of tryMetrics) {
      try {
        Object.assign(out, await getAccountInsightsTotal(igUserId, token, {
          metrics: [metric], since, until, breakdown,
        }));
      } catch (inner) {
        if (isAuthError(inner) || isAccountRangeError(inner)) throw inner;
      }
    }
    return out;
  }
}

// views is documented with breakdown follower_type; reach with follow_type.
// Live calls accept follow_type for both. Try follow_type first, then the
// documented alias for views only.
async function fetchFollowSplit(igUserId, token, since, until) {
  try {
    return await totalOrSplit(igUserId, token, {
      metrics: ['reach', 'views'], since, until, breakdown: 'follow_type',
    });
  } catch (err) {
    if (isAuthError(err) || isAccountRangeError(err)) throw err;
  }
  const out = {};
  try {
    Object.assign(out, await totalOrSplit(igUserId, token, {
      metrics: ['reach'], since, until, breakdown: 'follow_type',
    }));
  } catch (err) {
    if (isAuthError(err) || isAccountRangeError(err)) throw err;
  }
  for (const breakdown of ['follow_type', 'follower_type']) {
    if (out.views?.breakdowns && Object.keys(out.views.breakdowns).length > 0) break;
    try {
      const part = await totalOrSplit(igUserId, token, {
        metrics: ['views'], since, until, breakdown,
      });
      if (part.views) out.views = part.views;
    } catch (err) {
      if (isAuthError(err) || isAccountRangeError(err)) throw err;
    }
  }
  return out;
}

async function fetchOneDay(igUserId, token, day) {
  const { since, until } = utcDayRange(day);
  const totals = await totalOrSplit(igUserId, token, {
    metrics: ['reach', 'views', 'accounts_engaged'], since, until,
  });
  const followSplit = await fetchFollowSplit(igUserId, token, since, until);
  let productSplit = {};
  try {
    productSplit = await totalOrSplit(igUserId, token, {
      metrics: ['reach', 'views'], since, until, breakdown: 'media_product_type',
    });
  } catch (err) {
    if (isAuthError(err) || isAccountRangeError(err)) throw err;
  }
  let follows = {};
  try {
    follows = await totalOrSplit(igUserId, token, {
      metrics: ['follows_and_unfollows'], since, until, breakdown: 'follow_type',
    });
  } catch (err) {
    if (isAuthError(err) || isAccountRangeError(err)) throw err;
    // Under 100 followers Meta omits follows_and_unfollows. That is not fatal.
  }
  return buildDayMetrics({ totals, followSplit, productSplit, follows });
}

function rememberStop(reason) {
  setSyncState(STATE_DONE, '1');
  setSyncState(STATE_REASON, reason);
}

/**
 * Store one UTC day per row, walking backward from yesterday.
 * refreshRecentDays re-fetches the latest complete days (insights lag up to 48h).
 * backfillDays continues a persisted cursor toward the 2-year floor.
 */
export async function syncAccountInsights(conn, { refreshRecentDays = 0, backfillDays = 0, now = Date.now() } = {}) {
  if (!conn?.access_token || !conn.ig_user_id) return { refreshed: 0, backfilled: 0 };

  const floor = accountHistoryFloorDay(now);
  const yesterday = yesterdayUtc(now);
  let refreshed = 0;

  for (let i = 0; i < refreshRecentDays; i++) {
    const day = addUtcDays(yesterday, -i);
    if (day < floor) break;
    try {
      const metrics = await fetchOneDay(conn.ig_user_id, conn.access_token, day);
      if (dayHasMetrics(metrics)) upsertAccountInsightDay(day, metrics);
      refreshed++;
    } catch (err) {
      if (isAuthError(err)) throw err;
      console.warn(`[accountInsights] refresh ${day} failed: ${err.message}`);
    }
  }

  if (refreshRecentDays > 0) {
    await storeFollowerSeries(conn, now);
    await storeLiveFollowerCount(conn, now);
  }

  if (getSyncState(STATE_DONE) === '1' || backfillDays <= 0) {
    return { refreshed, backfilled: 0, done: getSyncState(STATE_DONE) === '1' };
  }

  let cursor = getSyncState(STATE_BEFORE) || addUtcDays(yesterday, -refreshRecentDays);
  if (cursor > yesterday) cursor = yesterday;
  let emptyStreak = Number(getSyncState(STATE_EMPTY) || '0');
  let backfilled = 0;

  while (backfilled < backfillDays) {
    if (cursor < floor) {
      rememberStop('Reached the backfill floor (2 years, or ANALYTICS_MIN_DATE when that is later).');
      break;
    }
    let metrics;
    try {
      metrics = await fetchOneDay(conn.ig_user_id, conn.access_token, cursor);
    } catch (err) {
      if (isAuthError(err)) throw err;
      if (isAccountRangeError(err)) {
        rememberStop(`Graph API rejected the range at ${cursor}: ${err.message}`);
        break;
      }
      console.warn(`[accountInsights] ${cursor} failed: ${err.message}`);
      cursor = addUtcDays(cursor, -1);
      backfilled++;
      continue;
    }
    if (dayHasMetrics(metrics)) {
      upsertAccountInsightDay(cursor, metrics);
      emptyStreak = 0;
    } else {
      emptyStreak += 1;
      if (emptyStreak >= EMPTY_DAY_STOP) {
        rememberStop(`${EMPTY_DAY_STOP} consecutive days returned no account insights (nothing older is available).`);
        cursor = addUtcDays(cursor, -1);
        break;
      }
    }
    cursor = addUtcDays(cursor, -1);
    backfilled++;
  }

  setSyncState(STATE_BEFORE, cursor);
  setSyncState(STATE_EMPTY, String(emptyStreak));
  if (backfilled > 0 || refreshed > 0) {
    console.log(`[accountInsights] refreshed ${refreshed} day(s), backfilled ${backfilled} (next ${cursor})`);
  }
  return { refreshed, backfilled, done: getSyncState(STATE_DONE) === '1', cursor };
}

async function storeFollowerSeries(conn, now) {
  const until = Math.floor(now / 1000);
  const since = until - 30 * 24 * 60 * 60;
  try {
    const series = await getFollowerCountSeries(conn.ig_user_id, conn.access_token, since, until);
    for (const point of series) {
      const day = dayKeyFromEndTime(point.endTime);
      if (!day || point.value == null) continue;
      upsertAccountInsightDay(day, { followers_count: point.value, followers_count_source: 'follower_count' });
    }
  } catch (err) {
    if (isAuthError(err)) throw err;
    // Expected under 100 followers, or if the metric is rejected.
    console.warn('[accountInsights] follower_count series skipped:', err.message);
  }
}

async function storeLiveFollowerCount(conn, now) {
  try {
    const profile = await getAccountProfile(conn.ig_user_id, conn.access_token);
    if (profile.followers_count == null) return;
    const today = new Date(now).toISOString().slice(0, 10);
    upsertAccountInsightDay(today, {
      followers_count: profile.followers_count,
      followers_count_source: 'profile',
    });
  } catch (err) {
    if (isAuthError(err)) throw err;
    console.warn('[accountInsights] profile follower count skipped:', err.message);
  }
}
