import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVideoUrl } from '../src/services/urlCheck.js';
import { isPermanentError } from '../src/services/errorClass.js';

const ok = (url) => assert.equal(checkVideoUrl(url), null, url);
const bad = (url, reason) => assert.equal(checkVideoUrl(url)?.reason, reason, url);

test('real video links pass', () => {
  ok('https://www.tiktok.com/@someone/video/7301234567890123456');
  ok('https://www.tiktok.com/@someone/video/7301234567890123456?is_from_webapp=1&sender_device=pc');
  ok('https://vm.tiktok.com/ZMabc123/');
  ok('https://www.tiktok.com/t/ZTabc123/');
  ok('https://www.instagram.com/p/Cabc123_-/');
  ok('https://www.instagram.com/reel/Cabc123/?igsh=xyz');
  ok('https://www.instagram.com/someone/reel/Cabc123/');
  ok('https://www.instagram.com/someone/p/Cabc123/');
  ok('https://www.instagram.com/share/reel/BAabc123');
  ok('https://www.instagram.com/stories/someone/3211234567890/');
  ok('https://www.facebook.com/ads/library/?id=123456789');
  ok('  https://www.instagram.com/reel/Cabc123/  ');
});

test('pasted notes are not links', () => {
  bad('remember to look at the hook in the first 2 seconds', 'not-a-link');
  bad('great example https://www.tiktok.com/@a/video/1', 'not-a-link');
  bad('', 'not-a-link');
  bad(null, 'not-a-link');
  bad('javascript:alert(1)', 'not-a-link');
});

test('several links run together are rejected', () => {
  bad('https://www.tiktok.com/@a/video/1https://www.tiktok.com/@b/video/2', 'multiple-links');
  bad('https://www.tiktok.com/@a/video/1 https://www.instagram.com/reel/abc/', 'multiple-links');
  bad('https://www.tiktok.com/@a/video/1\nhttps://www.tiktok.com/@b/video/2', 'multiple-links');
});

test('profile pages are rejected', () => {
  bad('https://www.tiktok.com/@someone', 'profile-page');
  bad('https://www.tiktok.com/@someone/?lang=en', 'profile-page');
  bad('https://www.instagram.com/someone/', 'profile-page');
  bad('https://www.instagram.com/someone/reels/', 'profile-page');
  bad('https://instagram.com/some.one_1?igsh=abc', 'profile-page');
});

test('photo posts and other sites are rejected', () => {
  bad('https://www.tiktok.com/@someone/photo/7301234567890123456', 'photo-post');
  bad('https://www.youtube.com/watch?v=abc', 'unsupported');
  bad('https://www.facebook.com/somepage/videos/123', 'unsupported');
  bad('https://www.instagram.com/', 'unsupported');
});

test('link errors are permanent', () => {
  assert.equal(isPermanentError('ERROR: Unsupported URL: https://example.com/x'), true);
  assert.equal(isPermanentError("ERROR: [generic] 'some note' is not a valid URL"), true);
  assert.equal(isPermanentError('Bad link: This is a profile page, not a video'), true);
  assert.equal(isPermanentError('ERROR: Unable to download webpage: timed out'), false);
});
