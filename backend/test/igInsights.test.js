import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  nextSnapshotPlan,
  enrichMediaMetrics,
  milestonesUpTo,
  dayKeyFromEndTime,
  utcDayRange,
  addUtcDays,
  accountHistoryFloorDay,
  isAccountRangeError,
  buildDayMetrics,
  dayHasMetrics,
  parseTotalValuePayload,
  parseTimeSeriesPayload,
  coverSourceUrl,
  COMMENTS_PERMISSION_NOTE,
  SNAPSHOT_WINDOW_MS,
} from '../src/services/igInsights.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('a post younger than an hour gets an initial snapshot only', () => {
  const postedAt = '2026-06-01T12:00:00.000Z';
  const now = Date.parse(postedAt) + 30 * 60 * 1000;
  const plan = nextSnapshotPlan({ postedAt, snapshots: [], now });
  assert.deepEqual(plan, { checkpoint: 'initial', missed: [], late: false });
});

test('the first time we see a 5-hour-old post, earlier checkpoints are missed', () => {
  const postedAt = '2026-06-01T12:00:00.000Z';
  const now = Date.parse(postedAt) + 5 * HOUR;
  const plan = nextSnapshotPlan({ postedAt, snapshots: [], now });
  assert.equal(plan.checkpoint, '+3h');
  assert.deepEqual(plan.missed, ['+1h']);
  assert.equal(plan.late, true);
});

test('an on-time +1h snapshot is due after the initial fetch and not again', () => {
  const postedAt = '2026-06-01T12:00:00.000Z';
  const posted = Date.parse(postedAt);
  const initial = nextSnapshotPlan({
    postedAt,
    snapshots: [],
    now: posted + 20 * 60 * 1000,
  });
  assert.equal(initial.checkpoint, 'initial');

  const due = nextSnapshotPlan({
    postedAt,
    snapshots: [{ fetchedAt: new Date(posted + 20 * 60 * 1000).toISOString() }],
    now: posted + 70 * 60 * 1000,
  });
  assert.equal(due.checkpoint, '+1h');
  assert.deepEqual(due.missed, []);
  assert.equal(due.late, false);

  const again = nextSnapshotPlan({
    postedAt,
    snapshots: [
      { fetchedAt: new Date(posted + 20 * 60 * 1000).toISOString() },
      { fetchedAt: new Date(posted + 70 * 60 * 1000).toISOString() },
    ],
    now: posted + 90 * 60 * 1000,
  });
  assert.equal(again, null);
});

test('daily checkpoints start at +3d and stop after the 60-day window', () => {
  const postedAt = '2026-06-01T12:00:00.000Z';
  const posted = Date.parse(postedAt);
  const plan = nextSnapshotPlan({
    postedAt,
    snapshots: [{ fetchedAt: new Date(posted + 60 * HOUR).toISOString() }],
    now: posted + 3 * DAY + HOUR,
  });
  assert.equal(plan.checkpoint, '+3d');

  const tooOld = nextSnapshotPlan({
    postedAt,
    snapshots: [],
    now: posted + SNAPSHOT_WINDOW_MS + 3 * DAY,
  });
  assert.equal(tooOld, null);

  const ids = milestonesUpTo(5 * DAY).map((m) => m.id);
  assert.deepEqual(ids, ['+1h', '+3h', '+12h', '+24h', '+48h', '+3d', '+4d', '+5d']);
});

test('watch time is exposed in milliseconds and seconds', () => {
  const enriched = enrichMediaMetrics({
    reach: 10,
    ig_reels_avg_watch_time: 4500,
    ig_reels_video_view_total_time: 90000,
  });
  assert.equal(enriched.ig_reels_avg_watch_time, 4500);
  assert.equal(enriched.ig_reels_avg_watch_time_ms, 4500);
  assert.equal(enriched.ig_reels_avg_watch_time_seconds, 4.5);
  assert.equal(enriched.ig_reels_video_view_total_time_seconds, 90);
  assert.equal(enrichMediaMetrics(null), null);
});

test('mcp watch-time conversion matches the backend', async () => {
  const mcp = await import('../../mcp/src/igInsights.js');
  const sample = { ig_reels_avg_watch_time: 1234, ig_reels_video_view_total_time: '2000' };
  assert.deepEqual(mcp.enrichMediaMetrics(sample), enrichMediaMetrics(sample));
  assert.equal(mcp.COMMENTS_PERMISSION_NOTE, COMMENTS_PERMISSION_NOTE);
  assert.equal(mcp.RETENTION_CURVE.available, false);
  assert.match(mcp.RETENTION_CURVE.reason, /per-second/);
  assert.match(mcp.REELS_SKIP_RATE_NOTE, /first 3 seconds/);
  assert.equal(mcp.followAttribution('REELS').available, false);
  assert.equal(mcp.followAttribution('FEED').available, true);
  assert.equal(mcp.AUDIENCE_SPLIT.available, false);
  assert.equal(mcp.TRAFFIC_SOURCES.available, false);
  assert.equal(mcp.durationFields(12.5).durationSource, 'download');
  assert.equal(mcp.durationFields(null).durationSeconds, null);
  assert.match(mcp.durationFields(null).durationNote, /does not return video duration/);
});

test('day keys, ranges, and the history floor', () => {
  assert.equal(dayKeyFromEndTime('2026-11-28T00:00:00.000Z'), '2026-11-27');
  assert.equal(dayKeyFromEndTime('2026-11-28T08:00:00+0000'), '2026-11-28');
  const range = utcDayRange('2026-11-27');
  assert.equal(range.until - range.since, 86400);
  assert.equal(addUtcDays('2026-11-27', -1), '2026-11-26');
  const now = Date.parse('2026-11-29T12:00:00.000Z');
  assert.equal(accountHistoryFloorDay(now, null), '2024-11-29');
  assert.equal(accountHistoryFloorDay(now, '2026-01-01'), '2026-01-01');
  assert.equal(accountHistoryFloorDay(now, '2020-01-01'), '2024-11-29');
});

test('range errors and total_value payloads', () => {
  assert.equal(isAccountRangeError(new Error('(#100) since and until must be within the last 2 years')), true);
  assert.equal(isAccountRangeError(new Error('(#100) metric is not available')), false);

  const parsed = parseTotalValuePayload({
    data: [{
      name: 'reach',
      total_value: {
        value: 30,
        breakdowns: [{
          dimension_keys: ['follow_type'],
          results: [
            { dimension_values: ['FOLLOWER'], value: 10 },
            { dimension_values: ['NON_FOLLOWER'], value: 20 },
          ],
        }],
      },
    }, {
      name: 'views',
      total_value: { value: 80, breakdowns: [] },
    }],
  });
  const metrics = buildDayMetrics({
    totals: { accounts_engaged: { value: 5, breakdowns: {} } },
    followSplit: parsed,
    productSplit: {
      views: {
        value: 80,
        breakdowns: { media_product_type: { REEL: 70, STORY: 10 } },
      },
    },
    follows: {
      follows_and_unfollows: {
        value: 3,
        breakdowns: { follow_type: { FOLLOWER: 4, NON_FOLLOWER: 1 } },
      },
    },
    followersCount: 1200,
  });
  assert.equal(metrics.reach, 30);
  assert.equal(metrics.views, 80);
  assert.equal(metrics.accounts_engaged, 5);
  assert.deepEqual(metrics.reach_by_follow_type, { FOLLOWER: 10, NON_FOLLOWER: 20 });
  assert.deepEqual(metrics.views_by_media_product_type, { REEL: 70, STORY: 10 });
  assert.deepEqual(metrics.follows_and_unfollows_by_follow_type, { FOLLOWER: 4, NON_FOLLOWER: 1 });
  assert.equal(metrics.followers_count, 1200);
  assert.equal(dayHasMetrics({}), false);
  assert.equal(dayHasMetrics(metrics), true);

  const series = parseTimeSeriesPayload({
    data: [{ name: 'follower_count', values: [{ value: 10, end_time: '2026-11-28T08:00:00+0000' }] }],
  });
  assert.equal(series.follower_count[0].value, 10);
  assert.equal(coverSourceUrl({ media_type: 'IMAGE', media_url: 'https://cdn/a.jpg' }), 'https://cdn/a.jpg');
  assert.equal(coverSourceUrl({ media_type: 'VIDEO', media_url: 'https://cdn/v.mp4', thumbnail_url: 'https://cdn/t.jpg' }), 'https://cdn/t.jpg');
  assert.equal(coverSourceUrl({ media_type: 'VIDEO', media_url: 'https://cdn/v.mp4' }), null);
});

test('insight rows, daily account upserts, comments, and duration persist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vinspo-ig-'));
  process.env.DB_PATH = join(dir, 'db.sqlite');
  const db = await import('../src/services/db.js');

  db.upsertIgMedia({
    id: 'm1',
    account_id: 'acct',
    permalink: 'https://instagram.com/reel/abc',
    caption: 'hello',
    media_type: 'VIDEO',
    media_product_type: 'REELS',
    posted_at: '2026-06-01T12:00:00.000Z',
    thumbnail_url: 'https://cdn.example/expired.jpg',
  });
  db.insertMediaInsightSnapshot('m1', { ig_reels_avg_watch_time: 2500, reach: 4 }, {
    checkpoint: '+1h',
    missed: [],
    late: false,
  });
  const history = db.getMediaInsightHistory('m1');
  assert.equal(history.length, 1);
  assert.equal(history[0].checkpoint, '+1h');
  assert.equal(history[0].metrics.ig_reels_avg_watch_time_seconds, 2.5);
  assert.equal(history[0].late, false);

  db.upsertAccountInsightDay('2026-06-01', { reach: 10 });
  db.upsertAccountInsightDay('2026-06-01', { views: 20, reach_by_follow_type: { FOLLOWER: 3, NON_FOLLOWER: 7 } });
  const days = db.listAccountInsights({ dateFrom: '2026-06-01', dateTo: '2026-06-02' });
  assert.equal(days.length, 1);
  assert.equal(days[0].periodEnd, '2026-06-01');
  assert.equal(days[0].fetchedAt, '2026-06-01');
  assert.equal(days[0].metrics.reach, 10);
  assert.equal(days[0].metrics.views, 20);
  assert.equal(days[0].metrics.reach_by_follow_type.NON_FOLLOWER, 7);

  db.replaceMediaComments('m1', [
    { id: 'c1', parent_id: null, username: 'ada', text: 'nice hook', like_count: 2, commented_at: '2026-06-01T13:00:00.000Z' },
    { id: 'c2', parent_id: 'c1', username: 'me', text: 'thanks', like_count: 0, commented_at: '2026-06-01T14:00:00.000Z' },
  ]);
  const comments = db.listMediaComments('m1');
  assert.equal(comments.length, 2);
  assert.equal(comments[0].text, 'nice hook');
  db.replaceMediaComments('m1', [{ id: 'c3', text: 'only this', commented_at: '2026-06-02T00:00:00.000Z' }]);
  assert.equal(db.listMediaComments('m1').length, 1);

  db.setIgMediaDuration('m1', 8.25);
  db.setIgMediaThumbnailPath('m1', 'ig-covers/m1.jpg');
  const media = db.getIgMedia('m1');
  assert.equal(media.duration_seconds, 8.25);
  assert.equal(media.thumbnail_path, 'ig-covers/m1.jpg');

  const listed = db.listIgMediaWithLatestInsights({ sortBy: 'ig_reels_avg_watch_time_seconds' });
  assert.equal(listed[0].latestMetrics.ig_reels_avg_watch_time_seconds, 2.5);

  db.setSyncState('account_backfill_before', '2026-05-01');
  assert.equal(db.getSyncState('account_backfill_before'), '2026-05-01');

  db.setMediaCommentsError('m1', 'missing scope');
  db.setSyncState('comments_blocked', '1');
  db.clearCommentSyncErrors();
  assert.equal(db.getIgMedia('m1').comments_error, null);
  assert.equal(db.getSyncState('comments_blocked'), '0');
});
