import { Router } from 'express';
import { randomUUID } from 'crypto';
import { access, unlink, rename, rm } from 'fs/promises';
import { constants } from 'fs';
import multer from 'multer';
import { join } from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const archiver = require('archiver');
import {
  initVideoDir,
  readManifest,
  writeManifest,
  listManifests,
  videoFile,
  frameFile,
  framesDir,
  VIDEOS_DIR,
} from '../services/storage.js';
import { extractFrameAtTime, detectShots } from '../services/shotDetector.js';
import { getVideoDuration, getVideoMetadata, platformForUrl } from '../services/downloader.js';
import { enqueue } from '../services/platformGuard.js';
import { isPermanentError } from '../services/errorClass.js';
import { checkVideoUrl, badLinkError } from '../services/urlCheck.js';
import { videoDir } from '../services/storage.js';
import { canonicalizeUrl, extractAccountFromUrl } from '../services/canonicalize.js';
import { getNotesForVideo, getVideoIdsInNotes, upsertAccount, getIgMediaByManifestId, getMediaInsightHistory } from '../services/db.js';
import { downloadAndProcess } from '../services/pipeline.js';
import { transcribeVideo } from '../services/transcriber.js';

const VINSPO_BASE = 'https://vinspo.iamareuben.xyz';

// Write uploads directly into VIDEOS_DIR so rename() stays on the same filesystem
// as the final destination (avoids EXDEV cross-device link errors with Docker volumes).
const upload = multer({
  storage: multer.diskStorage({
    destination: VIDEOS_DIR,
    filename: (req, file, cb) => cb(null, `upload-${randomUUID()}.mp4`),
  }),
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'video/mp4' || file.originalname.toLowerCase().endsWith('.mp4')) {
      cb(null, true);
    } else {
      cb(new Error('Only MP4 files are supported'));
    }
  },
});

const router = Router();

function detectPlatform(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    if (host === 'instagram.com') return 'instagram';
    if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 't.tiktok.com' || host === 'vt.tiktok.com') {
      // TikTok photo/slideshow posts (/photo/) are not downloadable as video
      if (/\/photo\//.test(u.pathname)) return null;
      return 'tiktok';
    }
    if (host === 'facebook.com' && u.pathname.startsWith('/ads/library') && u.searchParams.get('id')) {
      return 'facebook';
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Find an existing video by canonical ID or normalised URL.
 * Returns the manifest if found, null otherwise.
 */
async function findExistingVideo(canonical) {
  if (!canonical) return null;
  const manifests = await listManifests();
  if (canonical.canonicalId) {
    const byId = manifests.find((m) => m.canonicalId === canonical.canonicalId);
    if (byId) return byId;
  }
  if (canonical.normalizedUrl) {
    const byUrl = manifests.find((m) => m.normalizedUrl === canonical.normalizedUrl);
    if (byUrl) return byUrl;
  }
  return null;
}

// POST /api/videos/upload — upload an MP4 file directly
router.post('/upload', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No MP4 file provided' });

  const id = randomUUID();
  await initVideoDir(id);

  const dest = videoFile(id);
  await rename(req.file.path, dest);

  const title = req.file.originalname.replace(/\.mp4$/i, '');

  const manifest = {
    id,
    url: null,
    platform: 'upload',
    title,
    downloadedAt: new Date().toISOString(),
    status: 'processing',
    duration: null,
    shots: [],
    heroShotId: null,
    canonicalId: null,
    normalizedUrl: null,
    accountId: null,
    accountUsername: null,
    accountDisplayName: null,
    stats: null,
  };
  await writeManifest(id, manifest);

  // Fire-and-forget shot detection
  (async () => {
    try {
      const duration = await getVideoDuration(dest);
      const shots = await detectShots(dest, framesDir(id), duration);
      const heroShotId = shots.length > 0 ? shots[0].id : null;
      if (shots.length > 0) shots[0].isHero = true;
      const m = await readManifest(id);
      m.status = 'ready';
      m.duration = duration;
      m.shots = shots;
      m.heroShotId = heroShotId;
      await writeManifest(id, m);
    } catch (err) {
      console.error(`[upload pipeline] ${id}:`, err.message);
      try {
        const m = await readManifest(id);
        m.status = 'error';
        m.error = err.message;
        await writeManifest(id, m);
      } catch { /* ignore */ }
    }
  })();

  res.status(201).json({ id, status: 'processing', existing: false });
});

// POST /api/videos — submit URL (with dedup)
router.post('/', async (req, res) => {
  const { url, noteId } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });

  const bad = checkVideoUrl(url);
  if (bad) return res.status(400).json({ error: bad.message, reason: bad.reason });

  const platform = detectPlatform(url);
  if (!platform) {
    return res.status(400).json({ error: 'Unsupported URL — must be an Instagram, TikTok, or Facebook Ad Library link (TikTok photo posts are not supported)' });
  }

  // Dedup check
  const canonical = canonicalizeUrl(url);
  if (canonical) {
    const existing = await findExistingVideo(canonical);
    if (existing) {
      return res.status(200).json({ id: existing.id, status: existing.status, existing: true });
    }
  }

  const id = randomUUID();
  await initVideoDir(id);

  const manifest = {
    id,
    url,
    platform,
    title: '',
    downloadedAt: new Date().toISOString(),
    status: 'pending',
    duration: null,
    shots: [],
    heroShotId: null,
    canonicalId: canonical?.canonicalId || null,
    normalizedUrl: canonical?.normalizedUrl || null,
    accountId: null,
    accountUsername: null,
    accountDisplayName: null,
    stats: null,
  };
  await writeManifest(id, manifest);

  // Fire-and-forget — the user just asked for this one, so it jumps the queue
  downloadAndProcess(id, url, 0, { priority: 'user' });

  res.status(201).json({ id, status: 'pending', existing: false });
});

// POST /api/videos/retry-failed — re-queue every failed download that could still succeed.
// Goes into the paced background queue; permanently-gone videos are skipped.
router.post('/retry-failed', async (req, res) => {
  const manifests = await listManifests();
  const failed = manifests.filter((m) => m.status === 'error' && m.url);
  let queued = 0;
  let skippedPermanent = 0;
  for (const m of failed) {
    const bad = checkVideoUrl(m.url);
    if (bad || isPermanentError(m.error)) {
      // Relabel junk so the library shows why it will never download
      if (bad && m.error !== badLinkError(bad)) {
        const manifest = await readManifest(m.id);
        manifest.error = badLinkError(bad);
        delete manifest.retryCount;
        delete manifest.nextRetryAt;
        await writeManifest(m.id, manifest);
      }
      skippedPermanent++;
      continue;
    }
    const manifest = await readManifest(m.id);
    manifest.status = 'pending';
    manifest.error = null;
    delete manifest.retryCount;
    delete manifest.nextRetryAt;
    await writeManifest(m.id, manifest);
    downloadAndProcess(m.id, m.url);
    queued++;
  }
  res.json({ queued, skippedPermanent });
});

// Failed entries whose saved "URL" could never be a video: pasted notes,
// profile pages, several links run together, unsupported sites.
async function findJunk() {
  const manifests = await listManifests();
  const inNotes = new Set(getVideoIdsInNotes());
  return manifests
    .filter((m) => m.status === 'error' || m.status === 'pending')
    .map((m) => ({ m, bad: checkVideoUrl(m.url) }))
    .filter(({ m, bad }) => bad || /Unsupported URL|is not a valid URL/i.test(m.error || ''))
    .map(({ m, bad }) => ({
      id: m.id,
      url: m.url ?? '',
      reason: bad?.reason || 'unsupported',
      message: bad?.message || 'yt-dlp does not support this link',
      addedAt: m.downloadedAt || null,
      inNote: inNotes.has(m.id),
    }));
}

// GET /api/videos/junk — list junk entries for review. Deletes nothing.
router.get('/junk', async (req, res) => {
  res.json(await findJunk());
});

// POST /api/videos/junk/delete { ids: [...] } — permanently delete the listed
// entries. Only ids that are currently on the junk list are accepted, so this
// can never remove a real video; entries used in a note are left alone.
router.post('/junk/delete', async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const junk = new Map((await findJunk()).map((j) => [j.id, j]));
  const deleted = [];
  const refused = [];
  for (const id of ids) {
    const entry = junk.get(id);
    if (!entry) { refused.push({ id, why: 'not a junk entry' }); continue; }
    if (entry.inNote) { refused.push({ id, why: 'used in a note' }); continue; }
    await rm(videoDir(id), { recursive: true, force: true });
    deleted.push(id);
  }
  res.json({ deleted, refused });
});

// POST /api/videos/refresh-all-stats — bulk re-fetch metadata for all ready videos.
// Each fetch is a paced background job (shared with downloads, so the combined
// request rate per platform stays bounded); the response returns straight away.
router.post('/refresh-all-stats', async (req, res) => {
  const manifests = await listManifests();
  const targets = manifests.filter((m) => m.status === 'ready' && m.url != null);
  for (const m of targets) {
    enqueue({
      key: `stats:${m.id}`,
      platform: platformForUrl(m.url),
      run: async () => {
        const meta = await getVideoMetadata(m.url);
        const manifest = await readManifest(m.id);
        if (meta) {
          if (meta.title) manifest.title = meta.title;
          manifest.stats = meta.stats;
          manifest.statsError = false;
        } else {
          manifest.statsError = true;
        }
        await writeManifest(m.id, manifest);
      },
    });
  }
  res.json({ total: targets.length, queued: targets.length });
});

// GET /api/videos — list all
router.get('/', async (req, res) => {
  const manifests = await listManifests();
  const inNoteSet = getVideoIdsInNotes();
  const summaries = manifests.map(({ shots, ...rest }) => ({
    ...rest,
    shotCount: shots ? shots.length : 0,
    heroFrame: (() => {
      if (!shots || shots.length === 0) return null;
      const hero = shots.find((s) => s.id === rest.heroShotId) || shots[0];
      return hero ? hero.frameFile : null;
    })(),
    inNote: inNoteSet.has(rest.id),
    annotationCount: rest.annotations?.length ?? 0,
  }));
  res.json(summaries);
});

// GET /api/videos/search?q= — search by title, username, annotation content
router.get('/search', async (req, res) => {
  const q = (req.query.q || '').toLowerCase().trim();
  const manifests = await listManifests();
  const results = manifests
    .filter((m) => {
      if (!q) return true;
      const title = (m.title || '').toLowerCase();
      const username = (m.accountUsername || '').toLowerCase();
      const annotations = (m.annotations || []).map((a) => a.content.toLowerCase()).join(' ');
      return title.includes(q) || username.includes(q) || annotations.includes(q);
    })
    .map((m) => {
      const hero = m.shots?.find((s) => s.id === m.heroShotId) || m.shots?.[0];
      return {
        id: m.id,
        title: m.title,
        accountUsername: m.accountUsername,
        platform: m.platform,
        url: m.url,
        heroFrame: hero?.frameFile || null,
        annotationCount: m.annotations?.length ?? 0,
      };
    });
  res.json(results);
});

// POST /api/videos/:id/refresh-stats — re-fetch metadata for a single video
router.post('/:id/refresh-stats', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    if (!manifest.url) return res.status(400).json({ error: 'Video has no URL' });
    const meta = await getVideoMetadata(manifest.url);
    if (!meta) {
      manifest.statsError = true;
      await writeManifest(req.params.id, manifest);
      return res.status(502).json({ error: 'Metadata fetch failed' });
    }
    if (meta.title) manifest.title = meta.title;
    manifest.stats = meta.stats;
    manifest.statsError = false;
    // Upsert account if uploader info available
    if (meta.uploaderUsername) {
      const accountInfo = extractAccountFromUrl(manifest.url);
      const platform = accountInfo?.platform || manifest.platform;
      const acct = upsertAccount({
        username: meta.uploaderUsername,
        display_name: meta.uploaderDisplayName,
        ig_username: platform === 'instagram' ? meta.uploaderUsername : undefined,
        tt_username: platform === 'tiktok' ? meta.uploaderUsername : undefined,
        avatar_url: null,
      });
      manifest.accountId = acct.id;
      manifest.accountUsername = meta.uploaderUsername;
      manifest.accountDisplayName = meta.uploaderDisplayName;
    }
    await writeManifest(req.params.id, manifest);
    res.json(manifest);
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// GET /api/videos/:id — full manifest + backlinks
router.get('/:id', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    const backlinks = getNotesForVideo(req.params.id);
    const igMedia = getIgMediaByManifestId(req.params.id);
    const igInsights = igMedia
      ? { mediaType: igMedia.media_type, mediaProductType: igMedia.media_product_type, history: getMediaInsightHistory(igMedia.id) }
      : null;
    res.json({ ...manifest, backlinks, annotationCount: manifest.annotations?.length ?? 0, igInsights });
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// PATCH /api/videos/:id — update title, heroShotId, tags
router.patch('/:id', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    const { title, heroShotId, tags } = req.body;
    if (title !== undefined) manifest.title = title;
    if (tags !== undefined) manifest.tags = tags;
    if (heroShotId !== undefined) {
      manifest.heroShotId = heroShotId;
      manifest.shots = manifest.shots.map((s) => ({
        ...s,
        isHero: s.id === heroShotId,
      }));
    }
    await writeManifest(req.params.id, manifest);
    res.json(manifest);
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// POST /api/videos/:id/archive — mark as archived (hidden from library)
router.post('/:id/archive', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    manifest.status = 'archived';
    manifest.error = null;
    await writeManifest(req.params.id, manifest);
    res.json({ id: manifest.id, status: 'archived' });
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// POST /api/videos/:id/retry — re-run download + processing pipeline
router.post('/:id/retry', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    // Reset status so UI shows it's working again
    manifest.status = 'pending';
    manifest.error = null;
    delete manifest.retryCount;
    delete manifest.nextRetryAt;
    await writeManifest(req.params.id, manifest);
    downloadAndProcess(req.params.id, manifest.url, 0, { priority: 'user' });
    res.json({ id: manifest.id, status: 'pending' });
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// POST /api/videos/:id/shots — add shot at timestamp
router.post('/:id/shots', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    const { timestamp } = req.body;
    if (timestamp === undefined) return res.status(400).json({ error: 'timestamp is required' });

    const ms = Math.round(parseFloat(timestamp) * 1000);
    const filename = `frame_${ms}ms.jpg`;
    const outputPath = frameFile(req.params.id, ms);
    const vFile = videoFile(req.params.id);

    let exists = false;
    try {
      await access(outputPath, constants.F_OK);
      exists = true;
    } catch {
      exists = false;
    }

    if (!exists) {
      await extractFrameAtTime(vFile, parseFloat(timestamp), outputPath);
    }

    const shot = {
      id: randomUUID(),
      timestamp: parseFloat(timestamp),
      frameFile: `frames/${filename}`,
      isHero: false,
      label: '',
    };

    manifest.shots.push(shot);
    manifest.shots.sort((a, b) => a.timestamp - b.timestamp);
    await writeManifest(req.params.id, manifest);

    res.status(201).json(shot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/videos/:id/shots/:shotId — update label/tags
router.patch('/:id/shots/:shotId', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    const shot = manifest.shots.find((s) => s.id === req.params.shotId);
    if (!shot) return res.status(404).json({ error: 'Shot not found' });

    const { label, tags } = req.body;
    if (label !== undefined) shot.label = label;
    if (tags !== undefined) shot.tags = tags;

    await writeManifest(req.params.id, manifest);
    res.json(shot);
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// DELETE /api/videos/:id/shots/:shotId — remove shot
router.delete('/:id/shots/:shotId', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    const shotIndex = manifest.shots.findIndex((s) => s.id === req.params.shotId);
    if (shotIndex === -1) return res.status(404).json({ error: 'Shot not found' });

    const [shot] = manifest.shots.splice(shotIndex, 1);

    try {
      const fFile = frameFile(req.params.id, Math.round(shot.timestamp * 1000));
      await unlink(fFile);
    } catch {
      // ignore if file doesn't exist
    }

    if (manifest.heroShotId === shot.id && manifest.shots.length > 0) {
      manifest.heroShotId = manifest.shots[0].id;
      manifest.shots[0].isHero = true;
    } else if (manifest.heroShotId === shot.id) {
      manifest.heroShotId = null;
    }

    await writeManifest(req.params.id, manifest);
    res.json({ ok: true });
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// GET /api/videos/:id/annotations
router.get('/:id/annotations', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    res.json(manifest.annotations ?? []);
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// POST /api/videos/:id/annotations
router.post('/:id/annotations', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    const { content } = req.body;
    if (!content) return res.status(400).json({ error: 'content is required' });
    if (!manifest.annotations) manifest.annotations = [];
    const annotation = {
      id: randomUUID(),
      content,
      source: 'user',
      createdAt: new Date().toISOString(),
    };
    manifest.annotations.push(annotation);
    await writeManifest(req.params.id, manifest);
    res.status(201).json(annotation);
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// DELETE /api/videos/:id/annotations/:annotationId
router.delete('/:id/annotations/:annotationId', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);
    if (!manifest.annotations) return res.status(404).json({ error: 'Annotation not found' });
    const idx = manifest.annotations.findIndex((a) => a.id === req.params.annotationId);
    if (idx === -1) return res.status(404).json({ error: 'Annotation not found' });
    manifest.annotations.splice(idx, 1);
    await writeManifest(req.params.id, manifest);
    res.json({ ok: true });
  } catch {
    res.status(404).json({ error: 'Video not found' });
  }
});

// POST /api/videos/:id/transcribe — on-demand transcription via faster-whisper
router.post('/:id/transcribe', async (req, res) => {
  try {
    const manifest = await readManifest(req.params.id);

    if (manifest.isCarousel) {
      return res.status(400).json({ error: 'Cannot transcribe a carousel post' });
    }
    if (manifest.status !== 'ready') {
      return res.status(400).json({ error: 'Video is not ready' });
    }

    // Return cached transcript if already done
    if (manifest.transcript) {
      return res.json(manifest.transcript);
    }

    const vFile = videoFile(req.params.id);
    const result = await transcribeVideo(vFile);

    manifest.transcript = { ...result, createdAt: new Date().toISOString() };
    await writeManifest(req.params.id, manifest);

    res.json(manifest.transcript);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/videos/:id/export — download ZIP with JSON manifest + shot images
router.get('/:id/export', async (req, res) => {
  try {
    let manifest = await readManifest(req.params.id);

    if (manifest.status !== 'ready') {
      return res.status(400).json({ error: 'Video is not ready' });
    }

    // Auto-transcribe if missing
    if (!manifest.transcript && !manifest.isCarousel) {
      try {
        const vFile = videoFile(req.params.id);
        const result = await transcribeVideo(vFile);
        manifest.transcript = { ...result, createdAt: new Date().toISOString() };
        await writeManifest(req.params.id, manifest);
      } catch (err) {
        console.error(`[export] transcription failed for ${req.params.id}:`, err.message);
      }
    }

    const shots = manifest.shots || [];
    const duration = manifest.duration || 0;
    const segments = manifest.transcript?.segments || [];

    // Map each shot to its time window and overlapping transcript segments
    const shotsWithTranscript = shots.map((shot, i) => {
      const startTime = shot.timestamp;
      const endTime = i < shots.length - 1 ? shots[i + 1].timestamp : duration;
      const transcriptSegments = segments
        .filter((seg) => seg.end > startTime && seg.start < endTime)
        .map((seg) => ({
          start: seg.start,
          end: seg.end,
          text: seg.text.trim(),
        }));
      return {
        id: shot.id,
        index: i + 1,
        startTime,
        endTime,
        isHero: shot.id === manifest.heroShotId,
        label: shot.label || '',
        tags: shot.tags || [],
        frameFile: shot.frameFile,
        transcriptSegments,
      };
    });

    const exportJson = {
      exportedAt: new Date().toISOString(),
      video: {
        id: manifest.id,
        title: manifest.title || '',
        platform: manifest.platform,
        originalUrl: manifest.url || null,
        vinspoDeepLink: `${VINSPO_BASE}/video/${manifest.id}`,
        downloadedAt: manifest.downloadedAt,
        duration: manifest.duration,
        creator: {
          username: manifest.accountUsername || null,
          displayName: manifest.accountDisplayName || null,
          accountId: manifest.accountId || null,
        },
        stats: manifest.stats || null,
        tags: manifest.tags || [],
      },
      transcript: manifest.transcript
        ? {
            language: manifest.transcript.language,
            text: manifest.transcript.text,
            segments: manifest.transcript.segments || [],
          }
        : null,
      shots: shotsWithTranscript,
    };

    const safeTitle = (manifest.title || manifest.id).replace(/[^a-z0-9_\-]/gi, '_').slice(0, 60);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}_export.zip"`);

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => { throw err; });
    archive.pipe(res);

    archive.append(JSON.stringify(exportJson, null, 2), { name: 'manifest.json' });

    for (const shot of shotsWithTranscript) {
      const ms = Math.round(shot.startTime * 1000);
      const fPath = frameFile(req.params.id, ms);
      try {
        await access(fPath, constants.F_OK);
        archive.file(fPath, { name: `shots/shot_${String(shot.index).padStart(3, '0')}.jpg` });
      } catch {
        // frame missing — skip
      }
    }

    await archive.finalize();
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    }
  }
});

// GET /api/videos/:id/frame?t=2.34 — on-demand frame extract
router.get('/:id/frame', async (req, res) => {
  try {
    const { t } = req.query;
    if (!t) return res.status(400).json({ error: 't query param is required' });

    const timestamp = parseFloat(t);
    const ms = Math.round(timestamp * 1000);
    const outputPath = frameFile(req.params.id, ms);
    const vFile = videoFile(req.params.id);

    let exists = false;
    try {
      await access(outputPath, constants.F_OK);
      exists = true;
    } catch {
      exists = false;
    }

    if (!exists) {
      await extractFrameAtTime(vFile, timestamp, outputPath);
    }

    res.sendFile(outputPath);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
