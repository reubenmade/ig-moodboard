// Classifies yt-dlp / platform error messages. Shared by the platform guard,
// the downloader and the retry queue so they all agree on what an error means.

// The content is permanently gone — no point retrying.
const PERMANENT_PATTERNS = [
  /HTTP Error 404/i,
  /404[: ].*not found/i,
  /This post is no longer available/i,
  /not available in your country/i,
  /This content isn't available/i,
  /Video unavailable/i,
  /This media is not available/i,
  /account.*private/i,
  /Private account/i,
  /content.*removed/i,
  /post.*deleted/i,
  /does not exist/i,
  // Photo posts / carousels — no video to download, retrying won't help
  /No video formats found/i,
  // The link itself is the problem — nothing the platform does will change that
  /Unsupported URL/i,
  /is not a valid URL/i,
  /^Bad link:/i,
];

// The platform is refusing this server's IP outright.
const IP_BLOCK_PATTERNS = [
  /IP address is blocked/i,
  /\byour IP\b/i,
  /\bIP\b.*\b(blocked|banned)\b/i,
];

// The platform is telling us to slow down.
const RATE_LIMIT_PATTERNS = [
  /HTTP Error 429/i,
  /Too Many Requests/i,
  /rate.?limit/i,
];

export function isPermanentError(message) {
  if (!message) return false;
  return PERMANENT_PATTERNS.some((p) => p.test(message));
}

/** @returns {'ip-block' | 'rate-limit' | null} */
export function classifyBlock(message) {
  if (!message || isPermanentError(message)) return null;
  if (IP_BLOCK_PATTERNS.some((p) => p.test(message))) return 'ip-block';
  if (RATE_LIMIT_PATTERNS.some((p) => p.test(message))) return 'rate-limit';
  return null;
}
