import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'refs-'));
process.env.DB_PATH = join(dir, 'db.sqlite');

const saves = await import('../src/services/externalSaves.js');
const { getInternalApiToken } = await import('../src/services/db.js');
const { requireSessionOrInternal } = await import('../src/middleware/auth.js');
const { includeInLibrary } = await import('../src/routes/videos.js');
const { platformForUrl } = await import('../src/services/downloader.js');

const meta = {
  title: 'Hook in the first second',
  description: 'Caption from the platform #chatgpt_partner',
  uploaderUsername: 'some_creator',
  thumbnailUrl: 'https://cdn.example/thumb.jpg',
  canonicalId: 'instagram:AbC123',
  webpageUrl: 'https://www.instagram.com/p/AbC123/',
  stats: { viewCount: 120000, likeCount: 4000, commentCount: 80, shareCount: 12 },
};

function hooks(overrides = {}) {
  const calls = { fetch: 0, queue: 0 };
  return {
    calls,
    fetchMetadata: async () => { calls.fetch += 1; return overrides.meta === undefined ? meta : overrides.meta; },
    queueDownload: async () => { calls.queue += 1; return overrides.manifestId || 'manifest-1'; },
  };
}

function runMiddleware(mw, req) {
  return new Promise((resolve) => {
    const res = {
      status(code) { this.code = code; return this; },
      json() { resolve(this.code); },
    };
    mw(req, res, () => resolve('next'));
  });
}

test('normalises Instagram, TikTok, YouTube and X onto one URL per post', () => {
  const reel = saves.normalizeExternalUrl('https://www.instagram.com/reel/AbC123/?igsh=tracking');
  const post = saves.normalizeExternalUrl('https://instagram.com/p/AbC123');
  assert.equal(reel.normalizedUrl, post.normalizedUrl);
  assert.equal(reel.canonicalId, 'instagram:AbC123');
  assert.equal(reel.platform, 'instagram');

  const tiktok = saves.normalizeExternalUrl('https://www.tiktok.com/@creator/video/12345?is_from_webapp=1');
  assert.equal(tiktok.normalizedUrl, 'https://www.tiktok.com/video/12345');
  assert.equal(tiktok.canonicalId, 'tiktok:12345');

  const shorts = saves.normalizeExternalUrl('https://youtube.com/shorts/dQw4w9WgXcQ?si=abc');
  const shortLink = saves.normalizeExternalUrl('https://youtu.be/dQw4w9WgXcQ');
  const watch = saves.normalizeExternalUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3');
  assert.equal(shorts.normalizedUrl, shortLink.normalizedUrl);
  assert.equal(shorts.normalizedUrl, watch.normalizedUrl);
  assert.equal(shorts.canonicalId, 'youtube:dQw4w9WgXcQ');

  const x = saves.normalizeExternalUrl('https://x.com/OpenAI/status/99?s=20');
  const twitter = saves.normalizeExternalUrl('https://twitter.com/OpenAI/status/99');
  assert.equal(x.normalizedUrl, 'https://x.com/i/status/99');
  assert.equal(x.normalizedUrl, twitter.normalizedUrl);
  assert.equal(x.canonicalId, 'x:99');

  const other = saves.normalizeExternalUrl('https://Example.com/watch/1?utm_source=newsletter');
  assert.equal(other.platform, 'other');
  assert.equal(other.normalizedUrl, 'https://example.com/watch/1');
  assert.equal(other.canonicalId, null);
});

test('rejects a missing or non-http URL', () => {
  assert.throws(() => saves.normalizeExternalUrl(''), /url is required/);
  assert.throws(() => saves.normalizeExternalUrl('not a url'), /http/);
});

test('platformForUrl knows YouTube and X and does not treat other hosts as X', () => {
  assert.equal(platformForUrl('https://www.youtube.com/shorts/abc'), 'youtube');
  assert.equal(platformForUrl('https://youtu.be/abc'), 'youtube');
  assert.equal(platformForUrl('https://x.com/a/status/1'), 'x');
  assert.equal(platformForUrl('https://twitter.com/a/status/1'), 'x');
  assert.equal(platformForUrl('https://www.netflix.com/watch/1'), null);
  assert.equal(platformForUrl('https://www.instagram.com/reel/x/'), 'instagram');
  assert.equal(platformForUrl('https://www.tiktok.com/@a/video/1'), 'tiktok');
});

test('a reference manifest stays out of the main library', () => {
  assert.equal(includeInLibrary({ id: '1' }), true);
  assert.equal(includeInLibrary({ id: '2', isReference: true }), false);
  assert.equal(includeInLibrary(null), true);
});

test('saves metadata when the platform answers, and keeps manual caption', async () => {
  const h = hooks();
  const saved = await saves.saveExternalPost({
    url: 'https://www.instagram.com/reel/AbC123/',
    tags: ['brand-deals', '#ChatGPT'],
    notes: 'Strong hook, product in the first line',
    caption: 'My own note of the spoken line',
  }, h);
  assert.equal(saved.existing, false);
  assert.equal(saved.platform, 'instagram');
  assert.equal(saved.creatorHandle, 'some_creator');
  assert.equal(saved.caption, 'My own note of the spoken line');
  assert.equal(saved.thumbnailUrl, 'https://cdn.example/thumb.jpg');
  assert.equal(saved.metrics.viewCount, 120000);
  assert.deepEqual(saved.tags, ['brand-deals', 'chatgpt']);
  assert.equal(saved.notes, 'Strong hook, product in the first line');
  assert.equal(saved.capture, 'metadata');
  assert.equal(saved.videoStatus, 'queued');
  assert.equal(h.calls.fetch, 1);
  assert.equal(h.calls.queue, 1);
});

test('saving the same URL twice returns the existing item and does not scrape again', async () => {
  const h = hooks();
  const again = await saves.saveExternalPost({
    url: 'https://instagram.com/p/AbC123/?igsh=zzz',
    tags: ['should-not-apply'],
  }, h);
  assert.equal(again.existing, true);
  assert.equal(again.normalizedUrl, 'https://www.instagram.com/p/AbC123/');
  assert.equal(h.calls.fetch, 0);
  assert.equal(h.calls.queue, 0);
  assert.ok(!again.tags.includes('should-not-apply'));
});

test('YouTube Shorts and the watch URL are one item', async () => {
  const h = hooks({
    meta: { ...meta, uploaderUsername: 'yt_creator', canonicalId: 'youtube:dQw4w9WgXcQ', description: 'yt caption' },
  });
  const first = await saves.saveExternalPost({ url: 'https://www.youtube.com/shorts/dQw4w9WgXcQ' }, h);
  const second = await saves.saveExternalPost({ url: 'https://youtu.be/dQw4w9WgXcQ' }, h);
  assert.equal(second.existing, true);
  assert.equal(second.id, first.id);
  assert.equal(first.platform, 'youtube');
});

test('X status URLs dedupe and a blocked scrape still stores the link and manual fields', async () => {
  const h = hooks({ meta: null });
  const saved = await saves.saveExternalPost({
    url: 'https://x.com/grok/status/555',
    creatorHandle: '@grok',
    caption: 'Typed because X blocked the fetch',
    notes: 'Grok Bot sponsorship',
    tags: ['grokbot', 'brand-deals'],
  }, h);
  assert.equal(saved.capture, 'url_only');
  assert.ok(saved.metadataError);
  assert.equal(saved.creatorHandle, 'grok');
  assert.equal(saved.caption, 'Typed because X blocked the fetch');
  assert.equal(saved.notes, 'Grok Bot sponsorship');
  assert.equal(saved.manifestId, null);
  assert.equal(h.calls.queue, 0);

  const h2 = hooks({ meta: null });
  const again = await saves.saveExternalPost({ url: 'https://twitter.com/grok/status/555' }, h2);
  assert.equal(again.existing, true);
  assert.equal(again.id, saved.id);
  assert.equal(h2.calls.fetch, 0);
});

test('an unsupported platform is stored as a link and never scraped', async () => {
  const h = hooks();
  const saved = await saves.saveExternalPost({
    url: 'https://example.com/creator/post?utm_campaign=spring',
    creatorHandle: 'someone',
    notes: 'Off-platform reference',
  }, h);
  assert.equal(saved.platform, 'other');
  assert.equal(saved.normalizedUrl, 'https://example.com/creator/post');
  assert.equal(saved.capture, 'url_only');
  assert.equal(h.calls.fetch, 0);
  assert.equal(h.calls.queue, 0);
  assert.equal(saved.creatorHandle, 'someone');
});

test('a thrown metadata fetch still keeps the row', async () => {
  const saved = await saves.saveExternalPost({
    url: 'https://www.tiktok.com/@bambu/video/999',
    tags: ['bambulab'],
  }, {
    fetchMetadata: async () => { throw new Error('IP blocked'); },
    queueDownload: async () => { throw new Error('should not queue'); },
  });
  assert.equal(saved.capture, 'url_only');
  assert.match(saved.metadataError, /IP blocked/);
  assert.deepEqual(saved.tags, ['bambulab']);
});

test('tags can be added and removed, and notes can be replaced or cleared', async () => {
  const saved = await saves.saveExternalPost({
    url: 'https://www.tiktok.com/@bambu/video/999',
  }, { fetchMetadata: async () => null, queueDownload: async () => 'nope' });
  assert.equal(saved.existing, true);

  const tagged = await saves.tagExternalPost(saved.id, { add: ['Brand Deals', 'bambulab'], remove: [] });
  assert.deepEqual(tagged.tags, ['bambulab', 'brand-deals']);

  const removed = await saves.tagExternalPost(saved.id, { remove: ['bambulab'] });
  assert.deepEqual(removed.tags, ['brand-deals']);

  const noted = await saves.updateExternalPost(saved.id, { notes: 'Printer timelapse, product at 0:02' });
  assert.equal(noted.notes, 'Printer timelapse, product at 0:02');
  const cleared = await saves.updateExternalPost(saved.id, { notes: '' });
  assert.equal(cleared.notes, '');

  await assert.rejects(() => saves.tagExternalPost(saved.id, { add: ['!!!'] }), /Invalid tag/);
  await assert.rejects(() => saves.tagExternalPost(saved.id, {}), /add or remove/);
  await assert.rejects(() => saves.getExternalPost('missing'), /not found/);
});

test('hidden tags drop out of the main list and search, and come back when filtered or unhidden', async () => {
  await saves.setHiddenTags({ hide: ['brand-deals'] });
  const hidden = getListIds(await saves.listExternalPosts());
  assert.equal(hidden.includes(await idFor('https://www.instagram.com/p/AbC123/')), false);

  const byTag = await saves.listExternalPosts({ tag: 'brand-deals' });
  assert.ok(byTag.items.some((item) => item.tags.includes('brand-deals')));
  assert.ok(byTag.hiddenTags.includes('brand-deals'));

  const shown = await saves.listExternalPosts({ includeHidden: true });
  assert.ok(shown.hiddenCount === 0);
  assert.ok(shown.items.some((item) => item.hidden));

  const missed = await saves.searchExternalPosts({ query: 'Strong hook' });
  assert.equal(missed.items.length, 0);
  assert.ok(missed.hiddenCount >= 1);

  const found = await saves.searchExternalPosts({ query: 'some_creator', includeHidden: true });
  assert.ok(found.items.some((item) => item.creatorHandle === 'some_creator'));

  const noteHit = await saves.searchExternalPosts({ query: 'Off-platform reference', includeHidden: true });
  assert.equal(noteHit.items.length, 1);

  await saves.setHiddenTags({ unhide: ['brand-deals'] });
  const restored = await saves.listExternalPosts({ tag: 'chatgpt' });
  assert.ok(restored.items.length >= 1);
  assert.deepEqual(saves.getHiddenTags(), []);
});

test('the internal bearer is stable and opens the reference routes', async () => {
  const token = getInternalApiToken();
  assert.equal(getInternalApiToken(), token);
  assert.equal(token.length, 64);

  const previous = process.env.AUTH_PASSWORD;
  process.env.AUTH_PASSWORD = 'test-password';
  try {
    assert.equal(
      await runMiddleware(requireSessionOrInternal, { headers: { authorization: `Bearer ${token}` }, session: {} }),
      'next',
    );
    assert.equal(
      await runMiddleware(requireSessionOrInternal, { headers: { authorization: 'Bearer nope' }, session: {} }),
      401,
    );
    assert.equal(
      await runMiddleware(requireSessionOrInternal, { headers: {}, session: { authenticated: true } }),
      'next',
    );
  } finally {
    if (previous === undefined) delete process.env.AUTH_PASSWORD;
    else process.env.AUTH_PASSWORD = previous;
  }
});

async function idFor(url) {
  const norm = saves.normalizeExternalUrl(url);
  const listed = await saves.listExternalPosts({ includeHidden: true, limit: 200 });
  return listed.items.find((item) => item.normalizedUrl === norm.normalizedUrl)?.id;
}

function getListIds(result) {
  return result.items.map((item) => item.id);
}
