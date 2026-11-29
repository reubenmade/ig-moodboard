// Thin client for the Instagram Graph API (via Facebook Login for Business).
// API version pinned to v25.0 — bump deliberately if Meta deprecates fields we rely on.
import { parseTimeSeriesPayload, parseTotalValuePayload } from './igInsights.js';

const GRAPH_VERSION = 'v25.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

const APP_ID = process.env.META_APP_ID;
const APP_SECRET = process.env.META_APP_SECRET;

async function graphRequest(path, params = {}) {
  const url = new URL(`${GRAPH_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, v);
  }
  const res = await fetch(url);
  const data = await res.json();
  if (data.error) {
    const err = new Error(`Graph API error (${path}): ${data.error.message} [${data.error.type}/${data.error.code}]`);
    err.graphCode = data.error.code;
    err.graphSubcode = data.error.error_subcode;
    throw err;
  }
  return data;
}

export function getOAuthDialogUrl(redirectUri, state) {
  const url = new URL('https://www.facebook.com/v25.0/dialog/oauth');
  url.searchParams.set('client_id', APP_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  // instagram_manage_comments is required to read comment text. Tokens granted
  // before this scope was added keep working for insights; comments fail until
  // the user reconnects. See README.
  url.searchParams.set('scope', 'instagram_basic,instagram_manage_insights,instagram_manage_comments,pages_show_list,pages_read_engagement,business_management');
  url.searchParams.set('response_type', 'code');
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

export async function exchangeCodeForToken(code, redirectUri) {
  const data = await graphRequest('/oauth/access_token', {
    client_id: APP_ID,
    client_secret: APP_SECRET,
    redirect_uri: redirectUri,
    code,
  });
  return data.access_token; // short-lived
}

export async function getLongLivedToken(shortLivedToken) {
  const data = await graphRequest('/oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: APP_ID,
    client_secret: APP_SECRET,
    fb_exchange_token: shortLivedToken,
  });
  // expires_in is seconds (~60 days)
  const expiresAt = new Date(Date.now() + (data.expires_in || 60 * 24 * 60 * 60) * 1000).toISOString();
  return { accessToken: data.access_token, expiresAt };
}

// Refreshing a long-lived token resets its 60-day clock — same call as the initial exchange.
export const refreshLongLivedToken = getLongLivedToken;

// Each page comes back with its own Page access token. When the request is made
// with a long-lived User token, the Page tokens have no expiry date, so storing
// the Page token (not the 60-day User token) means the connection doesn't lapse
// every two months. It still dies if the user changes their Facebook password,
// removes the app, or Meta's 90-day data-access window passes without a login.
export async function listPages(userToken) {
  const data = await graphRequest('/me/accounts', { access_token: userToken, fields: 'id,name,access_token' });
  return data.data || [];
}

// Error 190 = OAuthException: the token expired, was revoked, or the session was
// invalidated (password change, logout from all devices). Only a new login fixes it.
export function isAuthError(err) {
  return err?.graphCode === 190 || /OAuthException\/190\]/.test(err?.message || '');
}

export async function getIgAccountForPage(pageId, token) {
  const data = await graphRequest(`/${pageId}`, {
    access_token: token,
    fields: 'instagram_business_account{id,username}',
  });
  return data.instagram_business_account || null;
}

export async function listMedia(igUserId, token, after) {
  // media_url is the image for IMAGE posts (there is no thumbnail_url) and the
  // video file for VIDEO. Cover selection ignores video files. See coverSourceUrl.
  const fields = 'id,permalink,caption,media_type,media_product_type,timestamp,thumbnail_url,media_url';
  const data = await graphRequest(`/${igUserId}/media`, {
    access_token: token,
    fields,
    limit: 50,
    after,
  });
  return {
    media: data.data || [],
    nextAfter: data.paging?.cursors?.after && data.paging?.next ? data.paging.cursors.after : null,
  };
}

const METRICS_BY_PRODUCT_TYPE = {
  FEED: ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'follows', 'profile_visits', 'profile_activity', 'reposts'],
  // follows/profile_visits are NOT supported for REELS — confirmed via Meta's own docs and
  // live API testing (every request including them is rejected outright). Account-level
  // follows_and_unfollows + followers_count snapshots are the closest available proxy.
  REELS: ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'reposts', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate'],
  STORY: ['reach', 'views', 'profile_visits', 'follows', 'navigation', 'link_clicks', 'replies'],
};

// There is no per-second retention series, and no follow_type breakdown, on this edge.
// Account-level reach/views breakdowns live in getAccountInsightsTotal.
// CAROUSEL_ALBUM has no media-level insights at all per the Graph API docs.
export function metricsForProductType(mediaProductType) {
  return METRICS_BY_PRODUCT_TYPE[mediaProductType] || METRICS_BY_PRODUCT_TYPE.FEED;
}

// Meta rejects the whole batch (error #100) if ANY requested metric is unsupported for a
// given media/product-type/age combo, and names the offending metrics in the error message.
// Rather than hardcode a "safe" list that will drift as Meta changes things, parse the
// rejected metric names out of the error and retry without them — self-correcting per media.
export function parseUnsupportedMetrics(message) {
  const match = message.match(/does not support the (.+?) metrics? for this media/i);
  if (!match) return [];
  return match[1].split(',').map((m) => m.trim()).filter(Boolean);
}

export async function getMediaInsights(mediaId, mediaProductType, token) {
  if (mediaProductType === 'CAROUSEL_ALBUM') {
    return null;
  }
  let metrics = metricsForProductType(mediaProductType);
  for (let attempt = 0; attempt < 5 && metrics.length > 0; attempt++) {
    try {
      const data = await graphRequest(`/${mediaId}/insights`, {
        access_token: token,
        metric: metrics.join(','),
      });
      const out = {};
      for (const item of data.data || []) {
        if (item.values?.length) {
          out[item.name] = item.values[0].value;
        } else if (item.total_value) {
          out[item.name] = item.total_value.value;
        }
      }
      return out;
    } catch (err) {
      const bad = parseUnsupportedMetrics(err.message);
      if (bad.length > 0) {
        metrics = metrics.filter((m) => !bad.includes(m));
        continue;
      }
      console.warn(`[metaGraph] insights fetch failed for ${mediaId}: ${err.message}`);
      return null;
    }
  }
  return null;
}

// ids= is capped by Meta at 50. Returns an object keyed by media id.
export async function getMediaFields(ids, token, fields = 'thumbnail_url,media_url,media_type') {
  if (!ids.length) return {};
  const data = await graphRequest('/', {
    access_token: token,
    ids: ids.join(','),
    fields,
  });
  return data || {};
}

// Top-level comments, plus replies when the edge returns them. Organic only.
// Requires instagram_manage_comments. Max 50 comments per page.
export async function listMediaComments(mediaId, token, { maxPages = 10 } = {}) {
  const comments = [];
  let after;
  for (let page = 0; page < maxPages; page++) {
    const data = await graphRequest(`/${mediaId}/comments`, {
      access_token: token,
      fields: 'id,text,username,timestamp,like_count,replies{id,text,username,timestamp,like_count}',
      limit: 50,
      after,
    });
    for (const c of data.data || []) {
      comments.push(normalizeComment(c, null));
      for (const r of c.replies?.data || []) comments.push(normalizeComment(r, c.id));
    }
    after = data.paging?.cursors?.after && data.paging?.next ? data.paging.cursors.after : null;
    if (!after) break;
  }
  return comments;
}

function normalizeComment(c, parentId) {
  return {
    id: c.id,
    parent_id: parentId,
    username: c.username || null,
    text: c.text || '',
    like_count: c.like_count ?? null,
    commented_at: c.timestamp || null,
  };
}

export function isCommentsPermissionError(err) {
  const msg = err?.message || '';
  return err?.graphCode === 10
    || err?.graphCode === 200
    || /instagram_manage_comments/i.test(msg)
    || (/permission/i.test(msg) && /comment/i.test(msg));
}

export async function getAccountProfile(igUserId, token) {
  return graphRequest(`/${igUserId}`, { access_token: token, fields: 'username,id,followers_count' });
}

// One total for [since, until], optional breakdown. Breakdowns require
// metric_type=total_value; time_series responses drop them.
export async function getAccountInsightsTotal(igUserId, token, { metrics, since, until, breakdown } = {}) {
  const data = await graphRequest(`/${igUserId}/insights`, {
    access_token: token,
    metric: metrics.join(','),
    period: 'day',
    metric_type: 'total_value',
    breakdown,
    since,
    until,
  });
  return parseTotalValuePayload(data);
}

// follower_count is a time series, last 30 days, and is omitted entirely for
// accounts with fewer than 100 followers. It does not take metric_type.
export async function getFollowerCountSeries(igUserId, token, since, until) {
  const data = await graphRequest(`/${igUserId}/insights`, {
    access_token: token,
    metric: 'follower_count',
    period: 'day',
    since,
    until,
  });
  return parseTimeSeriesPayload(data).follower_count || [];
}
