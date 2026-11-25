import { verifyApiKey } from '../services/apiKeys.js';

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
