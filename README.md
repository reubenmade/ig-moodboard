# Vinspo (ig-moodboard)

Save TikTok / Instagram / Facebook videos, break them into shots, annotate them, and track your own
Instagram analytics. Three images: `backend` (Express API + yt-dlp/ffmpeg pipeline), `frontend`
(nginx + React), `mcp` (read-only analytics MCP server).

## Local development

```bash
npm run install:all
npm run dev
```

Or with containers (builds from source):

```bash
cp .env.example .env
docker compose -f docker-compose.dev.yml up --build
```

Backend tests: `npm test --prefix backend`.

## Instagram analytics (Graph API)

The backend syncs the connected professional account and the MCP server reads
that database. Media insights are **lifetime totals** — the API forces
`period=lifetime` — so Vinspo polls and stores each response. It cannot ask
Meta for the value a Reel had at +1h once that moment has passed.

What the tools return:

| Need | Status | Where it comes from |
| --- | --- | --- |
| Retention curve (% still watching by second) | Not in the API | `retentionCurve.available` is `false` on every post. The in-app Retention chart is not on the Graph API. |
| Snapshots over time (+1h, +3h, +12h, +24h, +48h, then daily) | Stored by Vinspo | `get_post` → `metricsHistory[].checkpoint`. Timer in the backend process, every 15 minutes, for 60 days after publish. |
| Video duration | Not a media field | `durationSeconds`, measured with ffprobe after the file is downloaded. |
| Follower vs non-follower reach and views | Account-level only | `get_account_insights` → `reach_by_follow_type`, `views_by_follow_type`. Not available per Reel (`audienceSplit.available` is `false`). |
| Daily account history | Stored, backfilled | One UTC day per row (`periodEnd`). Walks back ~2 years, or `ANALYTICS_MIN_DATE` if that is later, a few days per tick. |
| Comment text | Stored when the scope is granted | `get_post` → `comments`. Needs `instagram_manage_comments`. |
| Cover image | Stored copy | `coverFile` under `ig-covers/` on the data volume. `thumbnailUrl` is the CDN URL and expires. |
| `reels_skip_rate` | Reel metric | Share of **initial** views that skipped in the **first 3 seconds** (skipped ÷ initial views). Estimated, in development. Raw API number, not rescaled. |
| Average watch time | Reel metric | `ig_reels_avg_watch_time` is the raw value (milliseconds). `ig_reels_avg_watch_time_seconds` is that divided by 1000. Same for `ig_reels_video_view_total_time`. |
| Follows / profile visits from a Reel | Not in the API | `follows` and `profile_visits` exist on FEED and STORY only. `followAttribution.available` is `false` for Reels. |
| Shot labels | Local only | `shots[].label` is typed in Vinspo. Instagram does not send scene labels. |
| Impression / traffic source (Explore, profile, hashtags) | Not in the API | Closest split is account `reach_by_media_product_type` / `views_by_media_product_type` (REEL, POST, STORY, AD, CAROUSEL). |

Metric names used on `GET /{ig-media-id}/insights`: `reach`, `views`, `likes`,
`comments`, `shares`, `saved`, `total_interactions`, `reposts`,
`ig_reels_avg_watch_time`, `ig_reels_video_view_total_time`, `reels_skip_rate`,
and on FEED/STORY also `follows`, `profile_visits`, `profile_activity`.

Metric names used on `GET /{ig-user-id}/insights`: `reach` and `views` (with
`breakdown=follow_type`, and `follower_type` as a fallback for views), `reach`
and `views` with `breakdown=media_product_type`, `accounts_engaged`,
`follows_and_unfollows` with `breakdown=follow_type`, and `follower_count`
(time series, last 30 days, accounts with at least 100 followers). The live
follower total also comes from the user field `followers_count`.

### What you have to do

No new service and no cron job. The timers start with the backend.

1. **Database.** Migrations run when the backend starts. They only add columns
   and tables (`ig_comments`, `ig_sync_state`, checkpoint columns, `period_end`).
   Old rows stay. Nothing has to be applied by hand.
2. **Reconnect Instagram** (My Content → reconnect) after this is deployed.
   The OAuth scope list now includes `instagram_manage_comments`. Until then,
   insights still sync and each post's `commentsError` says the scope is missing.
   In the Meta app, `instagram_manage_comments` has to be available to this
   app (development mode is enough for an admin/tester of the app). Existing
   scopes stay: `instagram_basic`, `instagram_manage_insights`,
   `pages_show_list`, `pages_read_engagement`, `business_management`.
3. **Optional env** (see `.env.example`): `INSIGHT_SNAPSHOT_INTERVAL_MINUTES`
   (default 15), `ACCOUNT_INSIGHTS_DAYS_PER_TICK` (default 3), and the existing
   `ANALYTICS_MIN_DATE` which also stops the account-day walk. No new variable
   is required, and the production compose file does not need a new service.
   Covers are files on the existing data volume (`ig-covers/`), served at
   `/media/ig-covers/…`.
4. **First run.** The scheduled sync picks up new posts within about 15 minutes
   and backfills account days from yesterday backward. A Full Backfill from
   My Content still only pulls **posts** (respecting `ANALYTICS_MIN_DATE`); it
   does not invent historical per-post checkpoints. Run one sync after
   reconnect so covers and comments for posts already in the database get saved
   while the CDN URLs still work.

`reels_skip_rate` and the watch-time fields are also described on the MCP tools
themselves (`list_posts`, `get_post`).

## Login and the MCP connector

The web app signs in with `AUTH_USERNAME` + `AUTH_PASSWORD`. If `AUTH_USERNAME` is unset the
backend only checks the password (and logs a warning), so adding the username is not a breaking
change. Login sessions are stored in `sessions.sqlite` on the data volume, so a restart or deploy
doesn't sign you out. They last 30 days, and changing `SESSION_SECRET` signs everyone out.

The MCP server accepts two kinds of bearer token on `/mcp`:

- **Static:** `MCP_AUTH_TOKEN` (Claude Code, curl).
- **OAuth:** for Claude.ai / Claude Desktop custom connectors. Add a connector with the URL
  `<MCP_PUBLIC_URL>/mcp` and no client ID. Claude registers itself and opens the browser:
  - With `VINSPO_APP_URL` set on the mcp container, you land on the app's `/mcp-authorize` page.
    Already signed in → click **Approve**. Not signed in → the normal app login, then Approve.
    The backend signs the approval with a key derived from `MCP_AUTH_TOKEN`, so it needs
    `MCP_AUTH_TOKEN` and `MCP_PUBLIC_URL` too.
  - Without it, the MCP server shows its own username/password form (`AUTH_USERNAME` /
    `AUTH_PASSWORD` on the mcp container; `MCP_AUTH_TOKEN` as the password if those are unset).

OAuth state is stateless (HMAC-signed client IDs, codes and tokens, key derived from
`MCP_AUTH_TOKEN`), so connectors keep working across restarts and deploys. Access tokens last a
day and refresh silently for up to a year. Changing `MCP_AUTH_TOKEN` signs every client out.

## How downloads are throttled

Everything that talks to a platform goes through `backend/src/services/platformGuard.js`:

- **Paced queue.** One job at a time per platform with a randomised gap (45–90 s for background
  work such as retries, startup recovery, syncs and "Retry all"; 5–10 s for a video you just
  added). A restart re-queues unfinished and failed videos into this queue. It never fires them at once.
- **Circuit breaker.** If a platform answers "IP blocked" (6 h), rate-limits (30 min), or fails
  5 times in a row (1 h), all requests to it stop. The cooldown doubles on each repeat, up to 24 h,
  and is stored in `data/platform-guard.json` so restarts don't reset it. After the cooldown one
  request goes out as a probe; if it works, normal service resumes.
- Settings → Downloads shows each platform's state, with manual Pause / Resume.

Tune with `DOWNLOAD_GAP_SECONDS` / `DOWNLOAD_USER_GAP_SECONDS` (see `.env.example`).

## Reference posts (other accounts)

Sponsored videos from other creators are saved on the References page and through the MCP server. They are not added to the Videos library, and they are not Reuben's own Instagram posts (`list_posts` is unchanged).

A save stores the URL immediately. Instagram, TikTok and YouTube (including Shorts) are then read with the same yt-dlp pipeline as the library: handle, caption, thumbnail, public counts, and — once the paced download finishes — the video file and transcript. X uses that same path and usually comes back as the link only, because X blocks unauthenticated scraping. Any other http(s) URL is stored as a link. A blocked fetch keeps the URL plus any handle, caption and notes that were typed in.

Tags (for example `brand-deals`, `chatgpt`) and a free-text note sit on each item. Hiding a tag is a saved setting: the References page and `list_external_posts` / `search_external_posts` leave those items out of the default view. Filtering by the tag still returns them.

The MCP process does not write the database. It reads an internal token the backend creates on startup and calls the API at `BACKEND_URL` (default `http://backend:3001`, which is the compose service name). No new API key. The MCP data volume stays read-only.

New MCP tools: `save_external_post`, `tag_external_post`, `update_external_post`, `list_external_posts`, `search_external_posts`, `get_external_post`, `set_hidden_external_tags`.

## Saving from the iPhone share sheet

Settings → iPhone Share Sheet creates an API key (shown once; only its hash is stored) and shows
the Shortcut setup. The Shortcut POSTs the shared text to `/api/quick-add` with
`Authorization: Bearer <key>`; the first link in it is saved. Keys work on that endpoint only —
the rest of the API still needs a logged-in session, and keys can only be created or revoked
from a session.

## Updating yt-dlp

The version is pinned in `backend/Dockerfile` (`ARG YT_DLP_VERSION`). Extractors for TikTok and
Instagram break often, so when downloads start failing, bump that line first. CI checks the built
image contains exactly the pinned version and that `--impersonate` still has a Chrome target.

## Deploy

Deploys are pull-based. This repo only builds and publishes images; it never touches the server.

1. A push to `main` runs `.github/workflows/docker-build.yml` on GitHub-hosted runners:
   unit tests → build each image and wait for its `HEALTHCHECK` to report healthy → push
   `ghcr.io/reubenmade/ig-moodboard-{backend,frontend,mcp}` as `:latest` and `:sha-<short sha>`.
   If any test or any image's health check fails, nothing is pushed.
2. The homeserver's deploy-agent polls `:latest` every minute. On a new digest it runs
   `docker compose up -d` for the `vinspo` stack, waits for every container to be healthy, and
   rolls back to the previous image if they aren't.

**Merging to `main` is deploying.**

Things that follow from that:

- **Production compose is not here.** It lives in `reubenmade/homeserver` under
  `/opt/stacks/vinspo/`. `docker-compose.dev.yml` is for local use only. A change that needs a new
  service, port, volume or env var needs a matching change there.
- **Env vars.** CI can't write the server's `.env`. Keep `.env.example` complete, and add any new
  variable on the server *before* merging the change that needs it.
- **Rollback restores the image, not the data.** The previous image will start against whatever
  the new one wrote, so schema and file-format changes must be additive.
- **Health checks must stay truthful.** Each image has a `HEALTHCHECK` in its Dockerfile; a check
  that fails on a good image causes a rollback loop.
