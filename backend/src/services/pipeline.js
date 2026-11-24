import { readManifest, writeManifest, videoFile, framesDir } from './storage.js';
import { downloadVideo, getVideoDuration, downloadCarousel, platformForUrl } from './downloader.js';
import { detectShots } from './shotDetector.js';
import { upsertAccount } from './db.js';
import { extractAccountFromUrl } from './canonicalize.js';
import { scheduleRetry } from './retryQueue.js';
import { isPermanentError } from './errorClass.js';
import { enqueue, pausedUntil } from './platformGuard.js';
import { transcribeVideo } from './transcriber.js';
import { checkVideoUrl, badLinkError } from './urlCheck.js';

/**
 * Queue a video for download + processing. Returns immediately-ish: the job
 * runs when the platform guard lets it (one at a time per platform, spaced out,
 * and not at all while the platform is paused).
 *
 * options.priority: 'user' for something the user just asked for (short gap),
 * 'background' (default) for retries, startup recovery, syncs and bulk actions.
 */
export function downloadAndProcess(id, url, retryCount = 0, options = {}) {
  return enqueue({
    key: `video:${id}`,
    platform: platformForUrl(url),
    priority: options.priority === 'user' ? 'user' : 'background',
    run: () => processVideo(id, url, retryCount, options),
  });
}

async function processVideo(id, url, retryCount, options) {
  const { autoTranscribe = false } = options;

  // A link that could never be a video fails here, permanently, without a
  // single request to the platform.
  const bad = checkVideoUrl(url);
  if (bad) {
    console.log(`[pipeline] ${id}: ${badLinkError(bad)} — not attempting`);
    try {
      const manifest = await readManifest(id);
      manifest.status = 'error';
      manifest.error = badLinkError(bad);
      delete manifest.retryCount;
      delete manifest.nextRetryAt;
      await writeManifest(id, manifest);
    } catch { /* ignore */ }
    return;
  }

  try {
    const vFile = videoFile(id);
    const fDir = framesDir(id);

    let manifest = await readManifest(id);
    manifest.status = 'processing';
    manifest.error = null;
    await writeManifest(id, manifest);

    // Download. Metadata (title, stats, account) comes back from the same
    // yt-dlp run, so each video costs one extraction rather than two.
    const meta = await downloadVideo(url, vFile);
    if (meta) {
      manifest = await readManifest(id);
      manifest.title = meta.title || manifest.title || '';
      manifest.stats = meta.stats;
      manifest.statsError = false;
      manifest.isCollab = meta.isCollab ?? false;
      manifest.collaborators = meta.collaborators ?? [];
      if (meta.canonicalId && !manifest.canonicalId) manifest.canonicalId = meta.canonicalId;
      if (meta.webpageUrl && !manifest.normalizedUrl) manifest.normalizedUrl = meta.webpageUrl;

      // Upsert account from metadata, falling back to handle extracted from URL
      const accountInfo = extractAccountFromUrl(url);
      const uploaderUsername = meta.uploaderUsername || accountInfo?.username || null;
      if (uploaderUsername) {
        const platform = accountInfo?.platform || manifest.platform;
        const acct = upsertAccount({
          username: uploaderUsername,
          display_name: meta.uploaderDisplayName,
          ig_username: platform === 'instagram' ? uploaderUsername : undefined,
          tt_username: platform === 'tiktok' ? uploaderUsername : undefined,
          ig_user_id: platform === 'instagram' ? (meta.uploaderUserId || undefined) : undefined,
          avatar_url: null,
        });
        manifest.accountId = acct.id;
        manifest.accountUsername = uploaderUsername;
        manifest.accountDisplayName = meta.uploaderDisplayName;
      }
      await writeManifest(id, manifest);
    } else {
      manifest.statsError = true;
      await writeManifest(id, manifest);
    }

    // Get duration
    const duration = await getVideoDuration(vFile);

    // Detect shots
    const shots = await detectShots(vFile, fDir, duration);

    const heroShotId = shots.length > 0 ? shots[0].id : null;
    if (shots.length > 0) shots[0].isHero = true;

    const finalManifest = await readManifest(id);
    finalManifest.status = 'ready';
    finalManifest.duration = duration;
    finalManifest.shots = shots;
    finalManifest.heroShotId = heroShotId;
    // Clear retry metadata on success
    delete finalManifest.retryCount;
    delete finalManifest.nextRetryAt;
    await writeManifest(id, finalManifest);

    // Auto-transcribe if requested (fire after manifest saved so status is 'ready')
    if (autoTranscribe) {
      try {
        console.log(`[pipeline] ${id}: auto-transcribing…`);
        const transcript = await transcribeVideo(vFile);
        const tManifest = await readManifest(id);
        tManifest.transcript = { ...transcript, createdAt: new Date().toISOString() };
        await writeManifest(id, tManifest);
        console.log(`[pipeline] ${id}: transcription done`);
      } catch (tErr) {
        console.error(`[pipeline] ${id}: transcription failed —`, tErr.message);
        // Non-fatal: video is already ready, just log the error
      }
    }
  } catch (err) {
    // "No video formats found" or ffprobe failure = carousel/photo — try downloading as images
    const isCarouselCandidate = /No video formats found/i.test(err.message) || /ffprobe exited with code/i.test(err.message);
    if (isCarouselCandidate) {
      console.log(`[pipeline] ${id}: no video formats — attempting carousel image download`);
      try {
        const slides = await downloadCarousel(url, framesDir(id));
        slides[0].isHero = true;
        const manifest = await readManifest(id);
        manifest.status = 'ready';
        manifest.isCarousel = true;
        manifest.duration = null;
        manifest.shots = slides;
        manifest.heroShotId = slides[0].id;
        delete manifest.retryCount;
        delete manifest.nextRetryAt;
        await writeManifest(id, manifest);
        console.log(`[pipeline] ${id}: carousel downloaded — ${slides.length} slides`);
        return;
      } catch (carouselErr) {
        console.log(`[pipeline] ${id}: carousel download also failed (${carouselErr.message.slice(0, 120)}) — marking not_video`);
        try {
          const manifest = await readManifest(id);
          manifest.status = 'not_video';
          manifest.error = null;
          await writeManifest(id, manifest);
        } catch { /* ignore */ }
        return;
      }
    }

    // The platform is paused — either this job's failure tripped the breaker
    // or a pause was set while it ran. Park it without spending a retry; the
    // queue holds it until the pause lifts.
    const platform = platformForUrl(url);
    const until = platform ? pausedUntil(platform) : 0;
    if (until) {
      console.warn(`[pipeline] ${id}: ${platform} is paused — parked until ${new Date(until).toISOString()}`);
      try {
        const manifest = await readManifest(id);
        manifest.status = 'error';
        manifest.error = `${platform} is blocking or rate-limiting this server. Downloads are paused and will resume automatically. (${err.message.slice(0, 200)})`;
        manifest.retryCount = retryCount;
        manifest.nextRetryAt = new Date(until).toISOString();
        await writeManifest(id, manifest);
      } catch { /* ignore */ }
      return { requeue: true };
    }

    console.error(`[pipeline error] ${id}:`, err.message);
    try {
      const manifest = await readManifest(id);
      manifest.status = 'error';
      manifest.error = err.message;
      await writeManifest(id, manifest);
    } catch {
      // ignore secondary error
    }

    if (!isPermanentError(err.message)) {
      scheduleRetry(id, url, retryCount);
    } else {
      console.log(`[pipeline] ${id}: permanent error, no retry — ${err.message.slice(0, 120)}`);
    }
  }
}
