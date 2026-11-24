// Everything that talks to TikTok / Instagram / Facebook goes through here.
//
// Two jobs:
//  1. Pacing — one request stream per platform, run serially with a randomised
//     gap between jobs, so no code path (startup recovery, retries, bulk sync,
//     "retry all") can ever produce a burst.
//  2. Circuit breaker — when a platform says "blocked" or "slow down", or keeps
//     failing, ALL traffic to it stops for a cooldown that doubles on each
//     repeat. The pause is persisted, so a container restart can't reset it.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { VIDEOS_DIR } from './storage.js';
import { classifyBlock, isPermanentError } from './errorClass.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

const num = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback; // compose passes unset vars as ''
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const config = {
  // Gap before a background job (retries, startup recovery, syncs, bulk actions).
  // Actual gap is randomised between 1× and 2× this value.
  backgroundGapMs: num('DOWNLOAD_GAP_SECONDS', 45) * 1000,
  // Gap before a job the user explicitly asked for (add video, retry one video).
  userGapMs: num('DOWNLOAD_USER_GAP_SECONDS', 5) * 1000,
  cooldownMs: {
    'ip-block': 6 * HOUR,
    'rate-limit': 30 * MIN,
    'repeated-failures': HOUR,
  },
  maxCooldownMs: 24 * HOUR,
  // Consecutive non-permanent failures on one platform before we assume
  // something is wrong and pause, even if the error text isn't recognised.
  failureThreshold: 5,
  // ...and they must be recent. A failure only extends the run if the previous
  // one was within this window; otherwise the count starts again from 1.
  failureWindowMs: 30 * MIN,
  // A block from long ago shouldn't make today's cooldown longer: strikes are
  // forgotten once this much time has passed since the last pause ended.
  strikeMemoryMs: 24 * HOUR,
  stateFile: process.env.PLATFORM_GUARD_STATE_FILE || join(VIDEOS_DIR, '..', 'platform-guard.json'),
};

// ── Circuit breaker ─────────────────────────────────────────────────────────

/** platform → { pausedUntil: ISO|null, reason, detail, strikes, failures } */
let breaker = load();

function load() {
  try {
    return JSON.parse(readFileSync(config.stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function save() {
  try {
    mkdirSync(dirname(config.stateFile), { recursive: true });
    const tmp = `${config.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(breaker, null, 2));
    renameSync(tmp, config.stateFile);
  } catch (err) {
    console.error('[guard] could not persist state:', err.message);
  }
}

function entry(platform) {
  return (breaker[platform] ??= { pausedUntil: null, reason: null, detail: null, strikes: 0, failures: 0 });
}

/** Timestamp (ms) the platform is paused until, or 0 if it isn't paused. */
export function pausedUntil(platform) {
  const until = breaker[platform]?.pausedUntil;
  if (!until) return 0;
  const t = new Date(until).getTime();
  return t > Date.now() ? t : 0;
}

export class PlatformPausedError extends Error {
  constructor(platform, until, reason) {
    super(`${platform} requests are paused until ${new Date(until).toISOString()} (${reason})`);
    this.code = 'PLATFORM_PAUSED';
    this.platform = platform;
    this.until = until;
  }
}

/** Throws if the platform is paused. Call before every outbound request. */
export function assertNotPaused(platform) {
  const until = pausedUntil(platform);
  if (until) throw new PlatformPausedError(platform, until, breaker[platform].reason);
}

function trip(platform, reason, detail) {
  const e = entry(platform);
  const lastPauseEnd = e.pausedUntil ? new Date(e.pausedUntil).getTime() : 0;
  if (lastPauseEnd && Date.now() - lastPauseEnd > config.strikeMemoryMs) e.strikes = 0;
  e.strikes += 1;
  e.failures = 0;
  e.lastFailureAt = null;
  const cooldown = Math.min(config.cooldownMs[reason] * 2 ** (e.strikes - 1), config.maxCooldownMs);
  e.pausedUntil = new Date(Date.now() + cooldown).toISOString();
  e.reason = reason;
  e.detail = String(detail || '').slice(0, 300);
  save();
  console.warn(`[guard] ${platform}: ${reason} — pausing all requests for ${Math.round(cooldown / MIN)} min (strike ${e.strikes})`);
}

export function reportSuccess(platform) {
  const e = breaker[platform];
  if (!e || (!e.strikes && !e.failures && !e.pausedUntil)) return;
  breaker[platform] = { pausedUntil: null, reason: null, detail: null, strikes: 0, failures: 0 };
  save();
}

/** Feed every failed platform request in here; it decides whether to pause. */
export function reportError(platform, message) {
  if (pausedUntil(platform)) return; // already paused; don't stack strikes
  const kind = classifyBlock(message);
  if (kind) return trip(platform, kind, message);
  if (isPermanentError(message)) return; // a clean "gone" answer says nothing about our standing
  const e = entry(platform);
  const now = Date.now();
  const last = e.lastFailureAt ? new Date(e.lastFailureAt).getTime() : 0;
  if (!last || now - last > config.failureWindowMs) e.failures = 0; // old failures don't count
  e.failures += 1;
  e.lastFailureAt = new Date(now).toISOString();
  if (e.failures >= config.failureThreshold) return trip(platform, 'repeated-failures', message);
  save();
}

/** Manual pause, e.g. from Settings. */
export function pause(platform, hours = 24) {
  const e = entry(platform);
  e.pausedUntil = new Date(Date.now() + hours * HOUR).toISOString();
  e.reason = 'manual';
  e.detail = null;
  save();
}

/** Lift a pause (strikes reset too, so the next trip starts from the base cooldown). */
export function resume(platform) {
  delete breaker[platform];
  save();
  const lane = lanes.get(platform);
  if (lane) schedule(lane);
}

// ── Paced queue ─────────────────────────────────────────────────────────────

const lanes = new Map();
const bootedAt = Date.now();

function laneFor(platform) {
  const name = platform || 'other';
  if (!lanes.has(name)) {
    // lastStart = boot time, so nothing automatic fires the instant we start.
    lanes.set(name, { name, jobs: [], running: null, lastStart: bootedAt, timer: null });
  }
  return lanes.get(name);
}

function gapFor(job) {
  const base = job.priority === 'user' ? config.userGapMs : config.backgroundGapMs;
  return base + Math.random() * base;
}

function nextJob(lane) {
  return lane.jobs.find((j) => j.priority === 'user') || lane.jobs[0];
}

function schedule(lane) {
  clearTimeout(lane.timer);
  lane.timer = null;
  if (lane.running || lane.jobs.length === 0) return;

  const job = nextJob(lane);
  job.gap ??= gapFor(job);
  const now = Date.now();
  const readyAt = Math.max(lane.lastStart + job.gap, pausedUntil(lane.name));
  if (readyAt > now) {
    lane.timer = setTimeout(() => schedule(lane), Math.min(readyAt - now, HOUR));
    return;
  }

  lane.jobs.splice(lane.jobs.indexOf(job), 1);
  lane.running = job;
  lane.lastStart = now;
  Promise.resolve()
    .then(() => job.run())
    .catch((err) => {
      console.error(`[guard] job ${job.key} threw:`, err.message);
    })
    .then((result) => {
      lane.running = null;
      if (result?.requeue) {
        // The platform paused mid-job. Keep the job at the front; it runs again
        // once the pause lifts, without having used up one of its retries.
        job.gap = undefined;
        lane.jobs.unshift(job);
      } else {
        job.resolve();
      }
      schedule(lane);
    });
}

/**
 * Queue a job for a platform. Jobs run one at a time per platform, spaced out.
 * `run` may resolve to `{ requeue: true }` to be put back at the front.
 * A second enqueue with the same key while one is queued or running is a no-op
 * (it only upgrades the priority), so nothing can be double-submitted.
 */
export function enqueue({ key, platform, priority = 'background', run }) {
  const lane = laneFor(platform);
  if (lane.running?.key === key) return lane.running.done;
  const existing = lane.jobs.find((j) => j.key === key);
  if (existing) {
    if (priority === 'user' && existing.priority !== 'user') {
      existing.priority = 'user';
      existing.gap = undefined;
      schedule(lane);
    }
    return existing.done;
  }
  const job = { key, priority, run };
  job.done = new Promise((resolve) => { job.resolve = resolve; });
  lane.jobs.push(job);
  schedule(lane);
  return job.done;
}

/** Snapshot for the Settings page. */
export function getStatus() {
  const names = new Set([...Object.keys(breaker), ...lanes.keys()]);
  const out = {};
  for (const name of names) {
    const lane = lanes.get(name);
    const until = pausedUntil(name);
    out[name] = {
      paused: Boolean(until),
      pausedUntil: until ? new Date(until).toISOString() : null,
      reason: until ? breaker[name].reason : null,
      detail: until ? breaker[name].detail : null,
      queued: lane?.jobs.length ?? 0,
      running: Boolean(lane?.running),
    };
  }
  return out;
}

/** Test helper: forget everything. */
export function _reset() {
  for (const lane of lanes.values()) clearTimeout(lane.timer);
  lanes.clear();
  breaker = {};
}
