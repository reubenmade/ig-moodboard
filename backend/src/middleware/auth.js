import { timingSafeEqual } from 'crypto';
import { verifyApiKey } from '../services/apiKeys.js';
import { getInternalApiToken } from '../services/db.js';

export function requireAuth(req, res, next) {
  // If no AUTH_PASSWORD is configured, auth is disabled (dev mode)
  if (!process.env.AUTH_PASSWORD) return next();
  if (req.session?.authenticated) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

/**
 * For endpoints built for non-browser clients (iOS Shortcuts): accept either a
 * logged-in session or an API key. Keys are only honoured on routes that use
 * this middleware, not on the rest of the API.
 */
export function requireSessionOrApiKey(req, res, next) {
  if (verifyApiKey(req)) return next();
  return requireAuth(req, res, next);
}

/**
 * Session, or the bearer token stored in app_settings (read by the MCP server).
 * A wrong bearer falls through to the session check rather than rejecting a
 * logged-in browser that happened to send another Authorization header.
 */
export function requireSessionOrInternal(req, res, next) {
  const header = req.headers.authorization || '';
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (presented) {
    const expected = getInternalApiToken();
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    if (a.length === b.length && timingSafeEqual(a, b)) return next();
  }
  return requireAuth(req, res, next);
}
