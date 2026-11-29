import { z } from 'zod';
import {
  listMediaWithLatestInsights,
  getMedia,
  getMediaInsightHistory,
  listAllMediaWithManifests,
  listAccountInsights,
} from './db.js';
import { readManifest } from './storage.js';
import * as externalApi from './externalApi.js';

const textContent = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

export function registerTools(server, deps = {}) {
  const refs = deps.externalApi || externalApi;
  server.registerTool(
    'list_posts',
    {
      description: 'List Instagram posts with their latest analytics snapshot. Sortable by any per-video metric (reach, views, likes, comments, shares, saved, total_interactions, follows, profile_visits, reposts, ig_reels_avg_watch_time, ig_reels_video_view_total_time, reels_skip_rate). NOTE: "follows" and "profile_visits" are only ever populated for FEED/Story posts — Instagram\'s Graph API does not expose per-post follow attribution for Reels at all (confirmed via direct API testing, not a bug here). For Reels, approximate "did this post drive follows" by cross-referencing each post\'s postedAt against get_account_insights\' daily follower_count snapshots — look for follower jumps in the days after a post went out.',
      inputSchema: {
        sortBy: z.string().optional().describe('Metric to sort by, e.g. "reach", "saved", "follows". Defaults to most recent first.'),
        order: z.enum(['asc', 'desc']).optional(),
        mediaType: z.string().optional().describe('Filter by media_type: IMAGE, VIDEO, or CAROUSEL_ALBUM'),
        dateFrom: z.string().optional().describe('ISO date — only posts on/after this date'),
        dateTo: z.string().optional().describe('ISO date — only posts on/before this date'),
        limit: z.number().int().positive().max(200).optional(),
      },
    },
    async (args) => textContent(listMediaWithLatestInsights(args))
  );

  server.registerTool(
    'get_post',
    {
      description: 'Get full detail for a single Instagram post: complete metrics history (every fetch over time), caption, permalink, and — if downloaded — the full transcript and shot list. Use this for per-video hook/performance analysis.',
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
      if (media.manifest_id) {
        try {
          const manifest = await readManifest(media.manifest_id);
          transcript = manifest.transcript || null;
          shots = (manifest.shots || []).map((s) => ({ id: s.id, timestamp: s.timestamp, isHero: s.isHero, label: s.label }));
          title = manifest.title || null;
        } catch { /* not downloaded yet */ }
      }
      return textContent({
        id: media.id,
        permalink: media.permalink,
        caption: media.caption,
        title,
        mediaType: media.media_type,
        mediaProductType: media.media_product_type,
        postedAt: media.posted_at,
        metricsHistory: history,
        transcript,
        shots,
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
      description: 'Get daily account-level Instagram insight snapshots (reach, accounts_engaged, followers_count) over a date range, for tracking overall growth trends. Since Reels have no per-post follows metric, this is also the primary tool for approximating follow attribution: compare followers_count just before vs. in the days after a given post\'s postedAt (from list_posts/get_post) to estimate whether that post drove growth. This is an approximation, not exact per-post attribution — say so when reporting results.',
      inputSchema: {
        dateFrom: z.string().optional().describe('ISO date'),
        dateTo: z.string().optional().describe('ISO date'),
      },
    },
    async (args) => textContent(listAccountInsights(args))
  );

  // Reference posts from other accounts. These never appear in list_posts,
  // which stays Reuben's own Instagram media.
  server.registerTool(
    'save_external_post',
    {
      description: 'Save someone else\'s post into Vinspo as a reference example (brand deals, sponsored videos). It is stored separately from Reuben\'s own posts and from the main Videos library. Instagram, TikTok and YouTube (including Shorts) are fetched for creator handle, caption, thumbnail and public counts, then the video and transcript are queued through the existing downloader. X is attempted the same way and often comes back link-only when X blocks scraping. Any other http(s) URL is stored as a link. If a fetch fails, the URL plus any manual fields you passed are kept. Saving a URL that normalises to one already saved returns that item with existing: true and does not scrape again. Pass refresh: true to try the fetch again on a link-only item.',
      inputSchema: {
        url: z.string().describe('Post URL. Instagram, TikTok, YouTube/Shorts and X are understood; other http(s) links are stored as-is.'),
        tags: z.array(z.string()).optional().describe('Tags to attach, e.g. ["brand-deals", "chatgpt"]. Lowercased; spaces become hyphens.'),
        notes: z.string().optional().describe('Free-text note about why this post is worth keeping.'),
        creatorHandle: z.string().optional().describe('Creator handle, with or without @. Used when the platform cannot be scraped, and kept if you set it.'),
        caption: z.string().optional().describe('Caption or spoken line. Kept as typed when you set it, so a scrape will not overwrite it.'),
        title: z.string().optional().describe('Short title. Filled from the platform when omitted.'),
        refresh: z.boolean().optional().describe('When the URL is already saved, try the metadata fetch again instead of only returning the existing item.'),
      },
    },
    async (args) => textContent(await refs.saveExternalPost(args))
  );

  server.registerTool(
    'tag_external_post',
    {
      description: 'Add and/or remove tags on a saved external reference post. Tags are normalised (lowercase, spaces to hyphens). Adding a tag that is already there, or removing one that is not, is a no-op.',
      inputSchema: {
        id: z.string().describe('Reference id from save_external_post or list_external_posts.'),
        add: z.array(z.string()).optional().describe('Tags to add, e.g. ["brand-deals", "bambulab"].'),
        remove: z.array(z.string()).optional().describe('Tags to remove.'),
      },
    },
    async (args) => textContent(await refs.tagExternalPost(args))
  );

  server.registerTool(
    'update_external_post',
    {
      description: 'Set the free-text notes or the manual fields (creator handle, caption, title) on a saved external reference. Pass notes as an empty string to clear them. Omitted fields are left unchanged.',
      inputSchema: {
        id: z.string().describe('Reference id.'),
        notes: z.string().optional().describe('Replacement notes. Empty string clears them.'),
        creatorHandle: z.string().optional().describe('Replacement handle. Empty string clears it.'),
        caption: z.string().optional().describe('Replacement caption. Empty string clears it.'),
        title: z.string().optional().describe('Replacement title. Empty string clears it.'),
      },
    },
    async (args) => textContent(await refs.updateExternalPost(args))
  );

  server.registerTool(
    'list_external_posts',
    {
      description: 'List saved external reference posts, newest first. This is not Reuben\'s own Instagram — use list_posts for that. Items carrying a tag that has been hidden from the main view are omitted unless you pass that tag as the filter or set includeHidden to true. The response includes hiddenTags (the persisted hide list), hiddenCount, and every tag in use.',
      inputSchema: {
        tag: z.string().optional().describe('Only posts with this tag. A hidden tag still matches, so this is how you open a hidden group.'),
        platform: z.enum(['instagram', 'tiktok', 'youtube', 'x', 'facebook', 'other']).optional(),
        includeHidden: z.boolean().optional().describe('Include posts whose tags are hidden from the main view. Defaults to false.'),
        limit: z.number().int().positive().max(200).optional(),
      },
    },
    async (args) => textContent(await refs.listExternalPosts(args))
  );

  server.registerTool(
    'search_external_posts',
    {
      description: 'Search saved external reference posts by caption, notes, creator handle, title, URL, tags and transcript. Hidden-tag items are left out of the main results unless includeHidden is true or tag is set; hiddenCount reports how many matches were withheld. Each hit includes a snippet.',
      inputSchema: {
        query: z.string().describe('Case-insensitive substring to search for.'),
        tag: z.string().optional().describe('Also require this tag.'),
        includeHidden: z.boolean().optional().describe('Include posts hidden from the main view. Defaults to false.'),
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (args) => textContent(await refs.searchExternalPosts(args))
  );

  server.registerTool(
    'get_external_post',
    {
      description: 'Full record for one saved external reference: metrics, tags, notes, video status, and the transcript once the downloader has finished. videoStatus is null, queued, pending, processing, ready, or error. capture is url_only, metadata, or full.',
      inputSchema: {
        id: z.string().describe('Reference id.'),
      },
    },
    async ({ id }) => textContent(await refs.getExternalPost(id))
  );

  server.registerTool(
    'set_hidden_external_tags',
    {
      description: 'Hide or unhide tags on the main reference list. The setting is persisted and applies to the Vinspo References page and to list_external_posts / search_external_posts. Hiding "brand-deals" keeps those posts out of the default view; filtering by that tag still returns them. Returns the full hidden-tag list.',
      inputSchema: {
        hide: z.array(z.string()).optional().describe('Tags to hide from the main view.'),
        unhide: z.array(z.string()).optional().describe('Tags to show in the main view again.'),
      },
    },
    async (args) => textContent(await refs.setHiddenExternalTags(args))
  );
}
