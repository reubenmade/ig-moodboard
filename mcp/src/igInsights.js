// Analyst-facing notes for fields the Instagram Graph API does not provide,
// plus the watch-time unit conversion. Kept in sync with
// backend/src/services/igInsights.js enrichMediaMetrics (backend tests compare them).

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

export const REELS_SKIP_RATE_NOTE =
  'reels_skip_rate is the share of initial Reel views that skipped during the first 3 seconds. '
  + 'Meta defines an initial view as the Reel starting to play for the first time in a Reel session, '
  + 'and calculates it as (views that skipped in the first 3 seconds) / (initial views). '
  + 'The metric is estimated and in development. Vinspo stores Meta\'s raw number with no scaling. '
  + 'The reference calls this a percentage: a value between 0 and 1 is a fraction (0.42 = 42%), and a value above 1 is already in percent. '
  + 'It is not a per-second retention curve.';

export const WATCH_TIME_NOTE =
  'ig_reels_avg_watch_time and ig_reels_video_view_total_time are the raw Graph API values. '
  + 'Meta\'s reference does not name a unit; measured values are milliseconds. '
  + 'ig_reels_avg_watch_time_ms / ig_reels_video_view_total_time_ms repeat that raw value, and the _seconds fields are raw / 1000.';

export const RETENTION_CURVE = {
  available: false,
  reason:
    'The Instagram Graph API does not expose a per-second retention curve (% still watching at each second). '
    + 'Media insights are lifetime totals only — period is forced to lifetime and cannot be changed — and there is no retention metric. '
    + 'The Retention chart in the Instagram app is not available through the API. '
    + 'Closest fields on a Reel: ig_reels_avg_watch_time (milliseconds, also given in seconds) and reels_skip_rate (skipped in the first 3 seconds).',
};

export const AUDIENCE_SPLIT = {
  available: false,
  level: 'media',
  reason:
    'Instagram media insights do not support a follower vs non-follower breakdown. '
    + 'The only media breakdowns are action_type (profile_activity, feed and stories) and story_navigation_action_type (story navigation). '
    + 'Per-post reach and views are lifetime totals. '
    + 'Account-level reach (breakdown follow_type) and views (breakdown follow_type, or follower_type if follow_type is rejected) are stored by get_account_insights as reach_by_follow_type and views_by_follow_type. '
    + 'That split is the whole account for that UTC day, not one Reel.',
};

export const TRAFFIC_SOURCES = {
  available: false,
  reason:
    'The Instagram Graph API has no impression or reach breakdown by traffic source (Explore, profile, hashtags, suggested, or shares). '
    + 'impressions is deprecated for media created after 2024-07-02 and was never split by source. '
    + 'The closest account-level split is media_product_type (REEL, POST, STORY, AD, CAROUSEL_CONTAINER) on reach and views, stored as reach_by_media_product_type and views_by_media_product_type on get_account_insights.',
};

export const SHOT_LABELS_NOTE =
  'shots[].label is a label typed in Vinspo and is empty until someone sets it. '
  + 'The Instagram Graph API does not provide automatic shot, scene, or topic labels. '
  + 'shots[].frameFile is a frame extracted locally after the video is downloaded.';

export function followAttribution(mediaProductType) {
  if (mediaProductType === 'REELS') {
    return {
      available: false,
      reason:
        'The Graph API rejects follows and profile_visits on REELS (those metrics exist only on FEED and STORY). '
        + 'Account-level follows_and_unfollows can be broken down by follow_type (FOLLOWER = new follows, NON_FOLLOWER = unfollows, as Meta returns them) but not by media_product_type, so follows cannot be attributed to Reels. '
        + 'Approximate by comparing get_account_insights followers_count in the days around postedAt.',
    };
  }
  if (mediaProductType === 'CAROUSEL_ALBUM') {
    return {
      available: false,
      reason: 'Carousel albums have no media-level insights, so follows and profile_visits are not available for them either.',
    };
  }
  return {
    available: true,
    fields: ['follows', 'profile_visits', 'profile_activity'],
    reason: 'follows and profile_visits on this FEED or STORY item are lifetime totals from the media insights edge. They are not returned for Reels.',
  };
}

export function durationFields(durationSeconds) {
  if (durationSeconds != null && durationSeconds !== '') {
    const n = Number(durationSeconds);
    return {
      durationSeconds: Number.isFinite(n) ? n : null,
      durationSource: 'download',
      durationNote: 'The Instagram media object has no duration field. This is the length of the downloaded file, measured locally with ffprobe.',
    };
  }
  return {
    durationSeconds: null,
    durationSource: null,
    durationNote: 'The Instagram Graph API does not return video duration. It is filled from the downloaded file (ffprobe) once Vinspo has saved the video. Photos and not-yet-downloaded Reels stay null.',
  };
}

export function coverFields(thumbnailPath, thumbnailUrl) {
  if (thumbnailPath) {
    return {
      thumbnailUrl: thumbnailUrl || null,
      coverFile: thumbnailPath,
      coverNote: 'coverFile is a copy on the Vinspo data volume (served at /media/' + thumbnailPath + '). thumbnailUrl is the Instagram CDN URL and expires.',
    };
  }
  if (thumbnailUrl) {
    return {
      thumbnailUrl,
      coverFile: null,
      coverNote: 'Only the Instagram CDN URL is stored so far. Sync saves a local copy when the URL still works. CDN URLs expire, and many Reels omit media_url when the audio is licensed.',
    };
  }
  return {
    thumbnailUrl: null,
    coverFile: null,
    coverNote: 'No cover URL. thumbnail_url is only returned for VIDEO media. IMAGE posts use media_url, which Meta omits when the media is flagged for copyright or licensed audio.',
  };
}

export const COMMENTS_PERMISSION_NOTE =
  'Comments are unavailable: the stored Facebook token does not include instagram_manage_comments. '
  + 'Reconnect Instagram from My Content so the new scope is granted. Insights keep syncing without it. '
  + 'The comments edge returns organic comments only (not comments on ads).';

export function commentsNote(error, count) {
  if (error) return error;
  if (count > 0) {
    return 'Comment text from the Graph API comments edge (organic comments only, not ads). Replies are included when the API returns them. Requires the instagram_manage_comments scope.';
  }
  return 'No comments stored yet. A post with zero comments stays empty. If every post is empty after a sync, reconnect Facebook Login so the token includes instagram_manage_comments.';
}
