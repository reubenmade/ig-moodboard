// Decides whether a saved "URL" is something we could ever download a video
// from. Anything that fails here is rejected before it reaches yt-dlp, so junk
// (pasted notes, profile pages, several links glued together) costs zero
// requests and can never count towards a platform pause.

const IG_POST_SEGMENTS = new Set(['p', 'reel', 'reels', 'tv', 'stories', 'share']);
const IG_PROFILE_TABS = new Set(['reels', 'tagged', 'saved', 'followers', 'following']);
const TIKTOK_HOSTS = new Set(['tiktok.com', 'vm.tiktok.com', 't.tiktok.com', 'vt.tiktok.com']);

const REASONS = {
  'not-a-link': 'This is text, not a link',
  'multiple-links': 'This is several links run together — add them one at a time',
  'profile-page': 'This is a profile page, not a video',
  'photo-post': 'TikTok photo posts are not supported',
  unsupported: 'Not an Instagram, TikTok, or Facebook Ad Library video link',
};

/**
 * @returns {null | { reason: keyof REASONS, message: string }} null when the URL looks downloadable.
 */
export function checkVideoUrl(raw) {
  const fail = (reason) => ({ reason, message: REASONS[reason] });
  const text = String(raw ?? '').trim();
  if (!text) return fail('not-a-link');

  const linkCount = (text.match(/https?:\/\//gi) || []).length;
  if (linkCount > 1) return fail('multiple-links');
  if (/\s/.test(text)) return fail('not-a-link');

  let u;
  try {
    u = new URL(text);
  } catch {
    return fail('not-a-link');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail('not-a-link');

  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);

  if (host === 'instagram.com') {
    if (parts.length === 0) return fail('unsupported');
    if (IG_POST_SEGMENTS.has(parts[0])) return null;
    // /username/p/CODE and /username/reel/CODE are posts; /username[/tab] is a profile
    if (parts.length === 1) return fail('profile-page');
    if (parts.length === 2 && IG_PROFILE_TABS.has(parts[1])) return fail('profile-page');
    return null;
  }

  if (TIKTOK_HOSTS.has(host)) {
    if (/\/photo\//.test(u.pathname)) return fail('photo-post');
    if (host === 'tiktok.com') {
      if (parts.length === 0) return fail('unsupported');
      if (parts.length === 1 && parts[0].startsWith('@')) return fail('profile-page');
    }
    return null;
  }

  if (host === 'facebook.com') {
    if (u.pathname.startsWith('/ads/library') && u.searchParams.get('id')) return null;
    return fail('unsupported');
  }

  return fail('unsupported');
}

/** Error text stored on a manifest for a link that failed the check. */
export function badLinkError(check) {
  return `Bad link: ${check.message}`;
}
