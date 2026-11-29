import { z } from 'zod';
import {
  listMediaWithLatestInsights,
  getMedia,
  getMediaInsightHistory,
  listAllMediaWithManifests,
  listAccountInsights,
  listComments,
} from './db.js';
import { readManifest } from './storage.js';
import {
  REELS_SKIP_RATE_NOTE,
  WATCH_TIME_NOTE,
  RETENTION_CURVE,
  AUDIENCE_SPLIT,
  TRAFFIC_SOURCES,
  SHOT_LABELS_NOTE,
  followAttribution,
  durationFields,
  coverFields,
  commentsNote,
} from './igInsights.js';

const textContent = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

export function registerTools(server) {
  server.registerTool(
    'list_posts',
    {
      description: [
        'List Instagram posts with their latest analytics snapshot.',
        'Sortable by reach, views, likes, comments, shares, saved, total_interactions, follows, profile_visits, reposts, ig_reels_avg_watch_time (milliseconds), ig_reels_avg_watch_time_seconds, ig_reels_video_view_total_time, ig_reels_video_view_total_time_seconds, reels_skip_rate.',
        WATCH_TIME_NOTE,
        REELS_SKIP_RATE_NOTE,
        'follows and profile_visits are only populated for FEED and STORY. The Graph API rejects them for REELS, and follows_and_unfollows is not broken down by media_product_type, so Reels cannot be credited with follows or profile visits. Approximate with get_account_insights followers_count around postedAt.',
        'Each post includes durationSeconds (from the downloaded file; the API has no duration field), coverFile (a stored copy of the cover — thumbnailUrl expires), retentionCurve.available=false (no per-second retention series), and audienceSplit.available=false (no per-post follower/non-follower split).',
        'metricsHistory on get_post is the checkpoint series: initial, +1h, +3h, +12h, +24h, +48h, then +3d onward while the post is under 60 days old. The API only returns the lifetime total at fetch time, so missed checkpoints cannot be backfilled.',
      ].join(' '),
      inputSchema: {
        sortBy: z.string().optional().describe('Metric to sort by, e.g. "reach", "saved", "follows". Defaults to most recent first.'),
        order: z.enum(['asc', 'desc']).optional(),
        mediaType: z.string().optional().describe('Filter by media_type: IMAGE, VIDEO, or CAROUSEL_ALBUM'),
        dateFrom: z.string().optional().describe('ISO date — only posts on/after this date'),
        dateTo: z.string().optional().describe('ISO date — only posts on/before this date'),
        limit: z.number().int().positive().max(200).optional(),
      },
    },
    async (args) => textContent(listMediaWithLatestInsights(args).map(annotatePost))
  );

  server.registerTool(
    'get_post',
    {
      description: [
        'Get one Instagram post: caption, permalink, duration, stored cover, comment text, and every insight snapshot.',
        'metricsHistory is ordered oldest first. checkpoint is initial, +1h, +3h, +12h, +24h, +48h, or +Nd (daily after publish, for 60 days). missedCheckpoints lists earlier points this fetch could not reconstruct because media insights are lifetime totals, not a time series. late=true means the fetch landed more than 20 minutes after that checkpoint.',
        WATCH_TIME_NOTE,
        REELS_SKIP_RATE_NOTE,
        'retentionCurve, audienceSplit, followAttribution, and trafficSources say explicitly when the Graph API does not provide that breakdown.',
        'comments are organic comment text (needs instagram_manage_comments on the token). shots[].label is a Vinspo label, not an Instagram label.',
      ].join(' '),
      inputSchema: {
        id: z.string().describe('The Instagram media id (from list_posts or search_transcripts)'),
      },
    },
    async ({ id }) => {
      const media = getMedia(id);
      if (!media) return textContent({ error: 'Post not found' });
      const history = getMediaInsightHistory(id);
      let transcript = null;
      let shots = null;
      let title = null;
      let manifestDuration = null;
      if (media.manifest_id) {
        try {
          const manifest = await readManifest(media.manifest_id);
          transcript = manifest.transcript || null;
          shots = (manifest.shots || []).map((s) => ({
            id: s.id,
            timestamp: s.timestamp,
            isHero: s.isHero,
            label: s.label,
            frameFile: s.frameFile || null,
          }));
          title = manifest.title || null;
          manifestDuration = manifest.duration ?? null;
        } catch { /* not downloaded yet */ }
      }
      let comments = [];
      let commentsLoadError = null;
      try {
        comments = listComments(id);
      } catch (err) {
        commentsLoadError = 'Comment storage is not in this database yet. Start the backend once so it can migrate, then sync.';
      }
      const duration = durationFields(media.duration_seconds ?? manifestDuration);
      const cover = coverFields(media.thumbnail_path, media.thumbnail_url);
      return textContent({
        ...annotatePost({
          id: media.id,
          permalink: media.permalink,
          caption: media.caption,
          mediaType: media.media_type,
          mediaProductType: media.media_product_type,
          postedAt: media.posted_at,
          durationSeconds: duration.durationSeconds,
          thumbnailUrl: cover.thumbnailUrl,
          coverFile: cover.coverFile,
          commentsError: commentsLoadError || media.comments_error || null,
        }),
        title,
        ...duration,
        ...cover,
        metricsHistory: history,
        reelsSkipRate: REELS_SKIP_RATE_NOTE,
        watchTime: WATCH_TIME_NOTE,
        comments,
        commentsNote: commentsNote(commentsLoadError || media.comments_error || null, comments.length),
        transcript,
        shots,
        shotLabels: SHOT_LABELS_NOTE,
      });
    }
  );

  server.registerTool(
    'search_transcripts',
    {
      description: 'Search transcripts of downloaded Instagram posts for a phrase (case-insensitive substring match). Returns each matching post with the matched snippet and its current metrics — use this to test hypotheses like "do posts that open with a question get more saves?"',
      inputSchema: {
        query: z.string().describe('Phrase or word to search for in transcripts'),
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async ({ query, limit = 50 }) => {
      const mediaList = listAllMediaWithManifests();
      const metricsByMedia = new Map(listMediaWithLatestInsights({}).map((m) => [m.id, m.latestMetrics]));
      const q = query.toLowerCase();
      const results = [];
      for (const media of mediaList) {
        if (results.length >= limit) break;
        let manifest;
        try { manifest = await readManifest(media.manifest_id); } catch { continue; }
        const text = manifest.transcript?.text;
        if (!text || !text.toLowerCase().includes(q)) continue;
        const idx = text.toLowerCase().indexOf(q);
        const snippet = text.slice(Math.max(0, idx - 60), idx + q.length + 60).trim();
        results.push({
          id: media.id,
          permalink: media.permalink,
          caption: media.caption,
          postedAt: media.posted_at,
          snippet,
          latestMetrics: metricsByMedia.get(media.id) || null,
        });
      }
      return textContent(results);
    }
  );

  server.registerTool(
    'get_account_insights',
    {
      description: [
        'Daily account-level Instagram insights. Rows with periodEnd are one UTC day (fetchedAt is that day, recordedAt is when Vinspo stored it).',
        'Rows without periodEnd are older fetches from before daily history; they may be a multi-day total and should not be read as a single day.',
        'metrics.reach, metrics.views, and metrics.accounts_engaged are that day\'s totals. reach_by_follow_type and views_by_follow_type split FOLLOWER / NON_FOLLOWER / UNKNOWN (account-wide, not per Reel). reach_by_media_product_type and views_by_media_product_type split REEL / POST / STORY / AD / CAROUSEL_CONTAINER — this is the surface, not Explore vs profile vs hashtags. Traffic-source breakdowns are not in the API.',
        'follows_and_unfollows_by_follow_type uses Meta\'s keys: FOLLOWER is new follows and NON_FOLLOWER is unfollows. It is not attributed to Reels. profile_visits attributed to Reels are not in the API.',
        'followers_count comes from the follower_count time series (last 30 days, accounts with at least 100 followers) or, on today\'s row, the live profile count (followers_count_source tells which).',
        'History is backfilled from yesterday toward 2 years, or ANALYTICS_MIN_DATE if that is later, until the API returns an empty stretch or rejects the range. The walk is a few UTC days per 15-minute tick inside the backend process (no cron). Insights can lag 48 hours; the last few days are refreshed daily.',
        'Per-Reel follower split and per-Reel follows are not here. See list_posts / get_post.',
      ].join(' '),
      inputSchema: {
        dateFrom: z.string().optional().describe('ISO date'),
        dateTo: z.string().optional().describe('ISO date'),
      },
    },
    async (args) => textContent(listAccountInsights(args))
  );
}

function annotatePost(post) {
  const duration = durationFields(post.durationSeconds);
  const cover = coverFields(post.coverFile, post.thumbnailUrl);
  return {
    ...post,
    durationSeconds: duration.durationSeconds,
    durationSource: duration.durationSource,
    durationNote: duration.durationNote,
    thumbnailUrl: cover.thumbnailUrl,
    coverFile: cover.coverFile,
    coverNote: cover.coverNote,
    retentionCurve: RETENTION_CURVE,
    audienceSplit: AUDIENCE_SPLIT,
    followAttribution: followAttribution(post.mediaProductType),
    trafficSources: TRAFFIC_SOURCES,
    reelsSkipRate: REELS_SKIP_RATE_NOTE,
    watchTime: WATCH_TIME_NOTE,
  };
}
