import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stateFile = join(mkdtempSync(join(tmpdir(), 'guard-')), 'state.json');
process.env.PLATFORM_GUARD_STATE_FILE = stateFile;
process.env.DOWNLOAD_GAP_SECONDS = '0.05';
process.env.DOWNLOAD_USER_GAP_SECONDS = '0.01';

const guard = await import('../src/services/platformGuard.js');
const { classifyBlock, isPermanentError } = await import('../src/services/errorClass.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => guard._reset());

test('classifies block, rate-limit and permanent errors', () => {
  assert.equal(classifyBlock('ERROR: [TikTok] 123: Your IP address is blocked from accessing this post'), 'ip-block');
  assert.equal(classifyBlock('ERROR: HTTP Error 429: Too Many Requests'), 'rate-limit');
  assert.equal(classifyBlock('ERROR: [Instagram] x: Requested content is not available, rate-limit reached or login required'), 'rate-limit');
  assert.equal(classifyBlock('ERROR: HTTP Error 404: Not Found'), null);
  assert.equal(classifyBlock('ERROR: Unable to download webpage: timed out'), null);
  assert.equal(isPermanentError('ERROR: HTTP Error 404: Not Found'), true);
});

test('a burst of jobs runs one at a time, spaced out', async () => {
  let active = 0;
  let maxActive = 0;
  const starts = [];
  const jobs = Array.from({ length: 5 }, (_, i) =>
    guard.enqueue({
      key: `v${i}`,
      platform: 'tiktok',
      run: async () => {
        starts.push(Date.now());
        active++;
        maxActive = Math.max(maxActive, active);
        await sleep(10);
        active--;
      },
    })
  );
  await Promise.all(jobs);
  assert.equal(maxActive, 1);
  assert.equal(starts.length, 5);
  for (let i = 1; i < starts.length; i++) {
    assert.ok(starts[i] - starts[i - 1] >= 45, `gap ${starts[i] - starts[i - 1]}ms too short`);
  }
});

test('the same key is never queued twice', async () => {
  let runs = 0;
  const run = async () => { runs++; };
  await Promise.all([
    guard.enqueue({ key: 'dup', platform: 'tiktok', run }),
    guard.enqueue({ key: 'dup', platform: 'tiktok', run }),
    guard.enqueue({ key: 'dup', platform: 'tiktok', run }),
  ]);
  assert.equal(runs, 1);
});

test('user jobs jump ahead of background jobs', async () => {
  const order = [];
  const mk = (key, priority) => guard.enqueue({ key, platform: 'tiktok', priority, run: async () => { order.push(key); } });
  // 'first' starts immediately; the rest are waiting when 'user' arrives
  await Promise.all([mk('first', 'background'), mk('bg1', 'background'), mk('bg2', 'background'), mk('user', 'user')]);
  assert.deepEqual(order, ['first', 'user', 'bg1', 'bg2']);
});

test('an IP block pauses the platform, persists, and blocks further requests', () => {
  guard.reportError('tiktok', 'Your IP address is blocked from accessing this post');
  assert.ok(guard.pausedUntil('tiktok') - Date.now() > 5.9 * 3600_000);
  assert.throws(() => guard.assertNotPaused('tiktok'), { code: 'PLATFORM_PAUSED' });
  assert.doesNotThrow(() => guard.assertNotPaused('instagram'));
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).tiktok.pausedUntil);
});

test('cooldown doubles on repeat blocks and resets on success', () => {
  guard.reportError('instagram', 'HTTP Error 429: Too Many Requests');
  const first = guard.pausedUntil('instagram') - Date.now();
  // simulate the pause expiring, then the probe request getting blocked again
  guard.pause('instagram', 0);
  guard.reportError('instagram', 'HTTP Error 429: Too Many Requests');
  const second = guard.pausedUntil('instagram') - Date.now();
  assert.ok(second > first * 1.9, `${second} vs ${first}`);
  guard.pause('instagram', 0);
  guard.reportSuccess('instagram');
  guard.reportError('instagram', 'HTTP Error 429: Too Many Requests');
  assert.ok(guard.pausedUntil('instagram') - Date.now() < first * 1.1);
});

test('repeated unrecognised failures pause; permanent errors do not count', () => {
  for (let i = 0; i < 10; i++) guard.reportError('tiktok', 'HTTP Error 404: Not Found');
  assert.equal(guard.pausedUntil('tiktok'), 0);
  for (let i = 0; i < 4; i++) guard.reportError('tiktok', 'Unable to extract webpage video data');
  assert.equal(guard.pausedUntil('tiktok'), 0);
  guard.reportError('tiktok', 'Unable to extract webpage video data');
  assert.ok(guard.pausedUntil('tiktok') > Date.now());
});

test('queued jobs do not run while paused; a requeued job runs again after resume', async () => {
  let attempts = 0;
  let others = 0;
  const first = guard.enqueue({
    key: 'probe',
    platform: 'tiktok',
    run: async () => {
      attempts++;
      if (attempts === 1) {
        guard.reportError('tiktok', 'Your IP address is blocked');
        return { requeue: true };
      }
    },
  });
  const rest = [1, 2, 3].map((i) => guard.enqueue({ key: `o${i}`, platform: 'tiktok', run: async () => { others++; } }));
  await sleep(400);
  assert.equal(attempts, 1, 'only the one probe request went out');
  assert.equal(others, 0, 'nothing else ran while paused');
  assert.equal(guard.getStatus().tiktok.queued, 4);
  guard.resume('tiktok');
  await Promise.all([first, ...rest]);
  assert.equal(attempts, 2);
  assert.equal(others, 3);
});

test('bad-link errors never count towards a pause', () => {
  for (let i = 0; i < 20; i++) {
    guard.reportError('tiktok', 'ERROR: Unsupported URL: https://www.tiktok.com/@someone');
    guard.reportError('tiktok', "ERROR: 'hello there' is not a valid URL");
    guard.reportError('tiktok', 'Bad link: This is a profile page, not a video');
  }
  assert.equal(guard.pausedUntil('tiktok'), 0);
});

test('old failures do not count: only a recent run of failures pauses', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (let i = 0; i < 4; i++) guard.reportError('tiktok', 'Unable to extract webpage video data');
  t.mock.timers.tick(31 * 60_000); // the run goes stale
  for (let i = 0; i < 4; i++) guard.reportError('tiktok', 'Unable to extract webpage video data');
  assert.equal(guard.pausedUntil('tiktok'), 0, '4 old + 4 new is not 5 in a row');
  guard.reportError('tiktok', 'Unable to extract webpage video data');
  assert.ok(guard.pausedUntil('tiktok') > Date.now());
});

test('strikes from a block long ago do not lengthen a new cooldown', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  guard.reportError('instagram', 'HTTP Error 429: Too Many Requests');
  const first = guard.pausedUntil('instagram') - Date.now();
  t.mock.timers.tick(first + 25 * 3600_000);
  guard.reportError('instagram', 'HTTP Error 429: Too Many Requests');
  assert.ok(guard.pausedUntil('instagram') - Date.now() <= first);
});
