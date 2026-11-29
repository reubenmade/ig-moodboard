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
