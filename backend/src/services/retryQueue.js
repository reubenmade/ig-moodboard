import { listManifests, readManifest, writeManifest } from './storage.js';
import { isPermanentError } from './errorClass.js';
import { checkVideoUrl } from './urlCheck.js';
// NOTE: downloadAndProcess is imported lazily to avoid a circular-dep issue at
// module-evaluation time (pipeline → retryQueue → pipeline).
// By the time scheduleRetry fires, both modules are fully loaded.

const BASE_DELAY_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_RETRIES = 8; // ~21 hours total at 2× backoff

export { isPermanentError };

// A timer set hours ago must not re-download something that has since
// succeeded, been retried by hand, or been deleted.
async function fireIfStillFailed(id, url, retryCount) {
  let manifest;
  try {
    manifest = await readManifest(id);
  } catch {
    return;
  }
  if (manifest.status !== 'error') return;
  // Lazy import avoids circular-dep at eval time.
  const { downloadAndProcess } = await import('./pipeline.js');
  // Goes through the paced queue like everything else.
  downloadAndProcess(id, url, retryCount);
}

function delayMs(retryCount) {
  return BASE_DELAY_MS * Math.pow(2, retryCount);
}

// Track IDs that already have a pending timer so we don't double-schedule.
const pending = new Set();

export async function scheduleRetry(id, url, retryCount) {
  if (pending.has(id)) return;
  if (retryCount >= MAX_RETRIES) {
    console.log(`[retry] ${id}: hit max retries (${MAX_RETRIES}), giving up`);
    return;
  }

  const delay = delayMs(retryCount);
  const nextRetryAt = new Date(Date.now() + delay).toISOString();
  const mins = Math.round(delay / 60000);

  // Persist retry metadata so the UI can show it and restarts honour it.
  try {
    const manifest = await readManifest(id);
    manifest.retryCount = retryCount;
    manifest.nextRetryAt = nextRetryAt;
    await writeManifest(id, manifest);
  } catch { /* ignore */ }

  pending.add(id);
  console.log(`[retry] ${id}: attempt ${retryCount + 1}/${MAX_RETRIES} scheduled in ${mins} min`);

  const t = setTimeout(() => {
    pending.delete(id);
    fireIfStillFailed(id, url, retryCount + 1);
  }, delay);
  t.unref?.();
}

/**
 * Called at server startup — picks up manifests that previously failed with a
 * retryable error.
 *
 * Retries whose time has already passed are NOT fired on a timer: they go
 * straight into the paced download queue (oldest due first), which runs them one
 * at a time per platform with a gap between each. However many failures have
 * piled up, a restart can never turn into a burst.
 */
export async function initRetryQueue() {
  let manifests;
  try {
    manifests = await listManifests();
  } catch {
    return;
  }

  const { downloadAndProcess } = await import('./pipeline.js');
  const now = Date.now();
  const due = [];
  let later = 0;

  for (const m of manifests) {
    if (m.status !== 'error' || !m.url) continue;
    if (isPermanentError(m.error) || checkVideoUrl(m.url)) continue;
    const retryCount = m.retryCount ?? 0;
    if (retryCount >= MAX_RETRIES) continue;
    if (pending.has(m.id)) continue;

    const dueAt = m.nextRetryAt ? new Date(m.nextRetryAt).getTime() : now + delayMs(retryCount);
    if (dueAt <= now) {
      due.push({ m, retryCount, dueAt });
      continue;
    }

    pending.add(m.id);
    later++;
    const t = setTimeout(() => {
      pending.delete(m.id);
      fireIfStillFailed(m.id, m.url, retryCount + 1);
    }, dueAt - now);
    t.unref?.();
  }

  due.sort((a, b) => a.dueAt - b.dueAt);
  for (const { m, retryCount } of due) downloadAndProcess(m.id, m.url, retryCount + 1);

  if (due.length || later) {
    console.log(`[retry] ${due.length} failed video(s) queued (paced), ${later} waiting on their backoff timer`);
  }
}
