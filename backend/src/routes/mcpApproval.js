import express from 'express';
import { createHash, createHmac, timingSafeEqual } from 'crypto';

// Approval page backend for the MCP server's OAuth flow (see mcp/src/oauth.js).
// The MCP server redirects the browser to <app>/mcp-authorize?request=<signed blob>; this
// route runs behind requireAuth, so only a signed-in user can approve. It signs a grant with
// the same key the MCP server uses (derived from MCP_AUTH_TOKEN) and returns the URL to send
// the browser back to.

const GRANT_TTL_MS = 2 * 60 * 1000;

function key() {
  return createHash('sha256').update(`vinspo-mcp-oauth:${process.env.MCP_AUTH_TOKEN}`).digest();
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', key()).update(body).digest('base64url')}`;
}

function verify(token, type) {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(createHmac('sha256', key()).update(body).digest('base64url'));
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.t !== type || (p.exp && p.exp < Date.now())) return null;
    return p;
  } catch {
    return null;
  }
}

function config() {
  const mcpUrl = (process.env.MCP_PUBLIC_URL || '').replace(/\/+$/, '');
  if (!process.env.MCP_AUTH_TOKEN || !mcpUrl) return null;
  return { mcpUrl };
}

const router = express.Router();

router.get('/', (req, res) => {
  if (!config()) return res.status(500).json({ error: 'MCP_AUTH_TOKEN / MCP_PUBLIC_URL are not configured on the backend' });
  const request = verify(req.query.request, 'req');
  if (!request) return res.status(400).json({ error: 'This request is invalid or has expired. Start the connection again from Claude.' });
  let redirectHost = '';
  try { redirectHost = new URL(request.ru).host; } catch { /* shown blank */ }
  res.json({ clientName: request.nm, redirectHost });
});

router.post('/', (req, res) => {
  const cfg = config();
  if (!cfg) return res.status(500).json({ error: 'MCP_AUTH_TOKEN / MCP_PUBLIC_URL are not configured on the backend' });
  const { request, approve } = req.body || {};
  const parsed = verify(request, 'req');
  if (!parsed) return res.status(400).json({ error: 'This request is invalid or has expired. Start the connection again from Claude.' });
  const grant = sign({ t: 'grant', req: request, ok: !!approve, exp: Date.now() + GRANT_TTL_MS });
  console.log(`[mcp-approval] ${approve ? 'approved' : 'denied'} "${parsed.nm}"`);
  res.json({ redirect: `${cfg.mcpUrl}/oauth/approved?grant=${encodeURIComponent(grant)}` });
});

export default router;
