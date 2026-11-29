import { randomBytes, createHash, createHmac, timingSafeEqual } from 'crypto';

// Minimal single-user OAuth 2.1 authorization server for MCP clients (Claude.ai / Claude
// Desktop custom connectors) that only speak OAuth.
//
// Everything is STATELESS: client IDs, authorization codes, access tokens and refresh tokens
// are HMAC-signed blobs. Nothing is held in memory that a restart could lose. That matters
// because every merge to main redeploys this container — with in-memory maps, each deploy
// forgot the registered client and every issued token, so Claude.ai's next call got
// "Unknown client" / 401 and the connector had to be removed and re-added.
//
// Revoking everything: change MCP_AUTH_TOKEN (the signing key is derived from it).
//
// Approval:
//   - When VINSPO_APP_URL is set, /oauth/authorize hands off to the web app
//     (<app>/mcp-authorize). If you're already signed in there it's one click on Approve;
//     otherwise the app's normal username/password login comes first. The app's backend signs
//     the approval with the same key (it also gets MCP_AUTH_TOKEN) and sends the browser back
//     to /oauth/approved here, which issues the code.
//   - Without VINSPO_APP_URL, this server shows its own username/password form
//     (AUTH_USERNAME / AUTH_PASSWORD, or MCP_AUTH_TOKEN as the password if those aren't set).

const CODE_TTL_MS = 5 * 60 * 1000;
const APPROVAL_REQUEST_TTL_MS = 15 * 60 * 1000; // time to sign in to the app and click Approve
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;        // 1 day; clients refresh silently
const REFRESH_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year, renewed on every refresh

let SIGNING_KEY;
function signingKey() {
  if (!SIGNING_KEY) {
    SIGNING_KEY = createHash('sha256').update(`vinspo-mcp-oauth:${process.env.MCP_AUTH_TOKEN}`).digest();
  }
  return SIGNING_KEY;
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = createHmac('sha256', signingKey()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/** Returns the payload if the signature is valid, the type matches and it hasn't expired. */
function verify(token, type) {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(createHmac('sha256', signingKey()).update(body).digest('base64url'));
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (payload.t !== type) return null;
  if (payload.exp && payload.exp < Date.now()) return null;
  return payload;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

function checkCredentials(username, password) {
  const expectedUser = process.env.AUTH_USERNAME;
  const expectedPass = process.env.AUTH_PASSWORD || process.env.MCP_AUTH_TOKEN;
  // Evaluate both so timing doesn't reveal which half was wrong.
  const userOk = expectedUser ? safeEqual((username || '').trim(), expectedUser) : true;
  const passOk = safeEqual(password, expectedPass);
  return userOk && passOk;
}

// Brute-force guard. Single-user server, so a global failure budget is simplest and can't be
// bypassed by spoofing X-Forwarded-For.
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
let failures = [];
function tooManyFailures() {
  const cutoff = Date.now() - FAILURE_WINDOW_MS;
  failures = failures.filter((t) => t > cutoff);
  return failures.length >= MAX_FAILURES;
}

// Codes are single-use. This set only needs to outlive the 5-minute code TTL, so losing it on
// a restart is harmless.
const usedCodes = new Map(); // code-hash -> expiresAt
function markCodeUsed(code, exp) {
  const now = Date.now();
  for (const [k, e] of usedCodes) if (e < now) usedCodes.delete(k);
  const key = createHash('sha256').update(code).digest('hex');
  if (usedCodes.has(key)) return false;
  usedCodes.set(key, exp);
  return true;
}

function issueTokens(clientId) {
  const now = Date.now();
  return {
    access_token: sign({ t: 'at', cid: clientId, exp: now + ACCESS_TOKEN_TTL_MS, n: randomBytes(8).toString('hex') }),
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: sign({ t: 'rt', cid: clientId, exp: now + REFRESH_TOKEN_TTL_MS, n: randomBytes(8).toString('hex') }),
    scope: 'mcp',
  };
}

export function isValidOAuthAccessToken(token) {
  const p = verify(token, 'at');
  return !!(p && verify(p.cid, 'c'));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Client credentials may arrive in the body or (some clients) as HTTP Basic. */
function clientIdFrom(req) {
  if (req.body?.client_id) return req.body.client_id;
  const h = req.headers.authorization || '';
  if (h.startsWith('Basic ')) {
    const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
    return decodeURIComponent(decoded.split(':')[0] || '');
  }
  return undefined;
}

function tokenError(res, error, description) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(400).json({ error, ...(description ? { error_description: description } : {}) });
}

function authorizePage({ clientName, fields, error, username }) {
  const hidden = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v ?? '')}" />`)
    .join('\n    ');
  const input = 'width:100%;padding:10px;margin-bottom:10px;box-sizing:border-box;font:inherit;border:1px solid #000;';
  return `<!doctype html>
<html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Vinspo — authorize</title></head>
<body style="font-family: ui-monospace, monospace; font-size: 13px; max-width: 360px; margin: 80px auto; padding: 0 16px;">
  <h3 style="letter-spacing:.06em;text-transform:uppercase;font-size:12px;">Authorize MCP access</h3>
  <p><strong>${escapeHtml(clientName)}</strong> is requesting read access to your Vinspo analytics.</p>
  ${error ? `<p style="color:#c00;">${escapeHtml(error)}</p>` : ''}
  <form method="POST" action="/oauth/authorize">
    ${hidden}
    <input type="text" name="username" placeholder="Username" autocomplete="username" autocapitalize="none"
      value="${escapeHtml(username || '')}" style="${input}" ${username ? '' : 'autofocus'} required />
    <input type="password" name="password" placeholder="Password" autocomplete="current-password"
      style="${input}" ${username ? 'autofocus' : ''} required />
    <button type="submit" style="width:100%;padding:10px;background:#000;color:#fff;border:0;font:inherit;cursor:pointer;">Authorize</button>
  </form>
</body></html>`;
}

function issueCodeRedirect(res, { baseUrl, clientId, redirectUri, state, codeChallenge }) {
  const code = sign({
    t: 'code',
    cid: clientId,
    ru: redirectUri,
    cc: codeChallenge,
    exp: Date.now() + CODE_TTL_MS,
    n: randomBytes(8).toString('hex'),
  });
  const url = new URL(redirectUri);
  url.searchParams.set('code', code);
  if (state) url.searchParams.set('state', state);
  url.searchParams.set('iss', baseUrl);
  return res.redirect(302, url.toString());
}

export function registerOAuthRoutes(app, { baseUrl, appUrl }) {
  const resource = `${baseUrl}/mcp`;

  const protectedResource = (req, res) => {
    res.json({
      resource,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp'],
    });
  };
  // RFC 9728: clients try the path-suffixed form first (/.well-known/oauth-protected-resource/mcp).
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  const authServer = (req, res) => {
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp'],
    });
  };
  app.get('/.well-known/oauth-authorization-server', authServer);
  app.get('/.well-known/oauth-authorization-server/mcp', authServer);
  app.get('/.well-known/openid-configuration', authServer);

  // Dynamic Client Registration (RFC 7591). The client_id itself carries the signed
  // redirect_uris, so a registration survives restarts and redeploys.
  app.post('/oauth/register', (req, res) => {
    const { redirect_uris, client_name } = req.body || {};
    if (!Array.isArray(redirect_uris) || redirect_uris.length === 0 || redirect_uris.some((u) => typeof u !== 'string')) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris is required' });
    }
    for (const u of redirect_uris) {
      try {
        const url = new URL(u);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        // https anywhere, http only on loopback, custom app schemes (desktop clients) allowed.
        if (['javascript:', 'data:', 'file:', 'vbscript:'].includes(url.protocol)) throw new Error('bad scheme');
        if (url.protocol === 'http:' && !loopback) throw new Error('http only on loopback');
      } catch {
        return res.status(400).json({ error: 'invalid_redirect_uri', error_description: `Invalid redirect_uri: ${u}` });
      }
    }
    const name = String(client_name || 'MCP Client').slice(0, 100);
    const clientId = sign({ t: 'c', r: redirect_uris, nm: name, iat: Date.now() });
    console.log(`[mcp:oauth] registered client "${name}", redirect_uris: ${redirect_uris.join(', ')}`);
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris,
      client_name: name,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'mcp',
    });
  });

  function loadClient(clientId, redirectUri) {
    const client = verify(clientId, 'c');
    if (!client) return { error: 'Unknown client. Remove the connector in Claude and add it again.' };
    if (!client.r.includes(redirectUri)) return { error: 'redirect_uri does not match the registered client.' };
    return { client };
  }

  app.get('/oauth/authorize', (req, res) => {
    const { client_id, redirect_uri, state, code_challenge, code_challenge_method, response_type } = req.query;
    const { client, error } = loadClient(client_id, redirect_uri);
    if (!client) {
      console.warn(`[mcp:oauth] authorize page rejected — ${error}`);
      return res.status(400).send(escapeHtml(error));
    }
    if (response_type !== 'code') return res.status(400).send('Only response_type=code is supported');
    if (!code_challenge || (code_challenge_method && code_challenge_method !== 'S256')) {
      return res.status(400).send('PKCE with code_challenge_method=S256 is required');
    }
    res.setHeader('Cache-Control', 'no-store');
    if (appUrl) {
      // Hand off to the web app's approval page, which uses the app's own login session.
      const request = sign({
        t: 'req',
        cid: client_id,
        ru: redirect_uri,
        st: state || '',
        cc: code_challenge,
        nm: client.nm,
        exp: Date.now() + APPROVAL_REQUEST_TTL_MS,
      });
      console.log(`[mcp:oauth] authorize — sending "${client.nm}" to the app for approval`);
      return res.redirect(302, `${appUrl}/mcp-authorize?request=${encodeURIComponent(request)}`);
    }
    res.send(authorizePage({
      clientName: client.nm,
      fields: { client_id, redirect_uri, state, code_challenge, code_challenge_method: 'S256' },
    }));
  });

  app.post('/oauth/authorize', (req, res) => {
    const { client_id, redirect_uri, state, code_challenge, username, password } = req.body || {};
    const { client, error } = loadClient(client_id, redirect_uri);
    if (!client) {
      console.warn(`[mcp:oauth] authorize rejected — ${error}`);
      return res.status(400).send(escapeHtml(error));
    }
    const fields = { client_id, redirect_uri, state, code_challenge, code_challenge_method: 'S256' };
    res.setHeader('Cache-Control', 'no-store');

    if (tooManyFailures()) {
      console.warn('[mcp:oauth] authorize rejected — too many failed attempts');
      return res.status(429).send(authorizePage({ clientName: client.nm, fields, username, error: 'Too many failed attempts. Try again in 15 minutes.' }));
    }
    if (!checkCredentials(username, password)) {
      failures.push(Date.now());
      console.warn(`[mcp:oauth] authorize rejected — wrong username or password (client: ${client.nm})`);
      return res.status(401).send(authorizePage({ clientName: client.nm, fields, username, error: 'Incorrect username or password.' }));
    }

    console.log(`[mcp:oauth] authorized client "${client.nm}" via password — code issued`);
    return issueCodeRedirect(res, { baseUrl, clientId: client_id, redirectUri: redirect_uri, state, codeChallenge: code_challenge });
  });

  // Return leg of the app hand-off. The grant is signed by the app backend after you clicked
  // Approve (or Deny) while signed in; it wraps the original request.
  app.get('/oauth/approved', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const grant = verify(req.query.grant, 'grant');
    const request = grant && verify(grant.req, 'req');
    if (!request) {
      console.warn('[mcp:oauth] approval rejected — invalid or expired grant');
      return res.status(400).send('This approval link is invalid or has expired. Start the connection again from Claude.');
    }
    const { client, error } = loadClient(request.cid, request.ru);
    if (!client) return res.status(400).send(escapeHtml(error));
    if (!grant.ok) {
      console.log(`[mcp:oauth] "${client.nm}" denied in the app`);
      const url = new URL(request.ru);
      url.searchParams.set('error', 'access_denied');
      if (request.st) url.searchParams.set('state', request.st);
      return res.redirect(302, url.toString());
    }
    console.log(`[mcp:oauth] authorized client "${client.nm}" via the app — code issued`);
    return issueCodeRedirect(res, { baseUrl, clientId: request.cid, redirectUri: request.ru, state: request.st, codeChallenge: request.cc });
  });

  app.post('/oauth/token', (req, res) => {
    const { grant_type } = req.body || {};
    const clientId = clientIdFrom(req);
    res.setHeader('Cache-Control', 'no-store');

    if (!verify(clientId, 'c')) {
      console.warn('[mcp:oauth] token request rejected — unknown client_id');
      return res.status(401).json({ error: 'invalid_client' });
    }

    if (grant_type === 'authorization_code') {
      const { code, redirect_uri, code_verifier } = req.body;
      const entry = verify(code, 'code');
      if (!entry) {
        console.warn('[mcp:oauth] token exchange rejected — invalid or expired code');
        return tokenError(res, 'invalid_grant', 'Invalid or expired authorization code');
      }
      if (entry.cid !== clientId || (redirect_uri && entry.ru !== redirect_uri)) {
        console.warn('[mcp:oauth] token exchange rejected — redirect_uri/client_id mismatch');
        return tokenError(res, 'invalid_grant', 'redirect_uri or client_id mismatch');
      }
      const computed = createHash('sha256').update(code_verifier || '').digest('base64url');
      if (!safeEqual(computed, entry.cc)) {
        console.warn('[mcp:oauth] token exchange rejected — PKCE verification failed');
        return tokenError(res, 'invalid_grant', 'PKCE verification failed');
      }
      if (!markCodeUsed(code, entry.exp)) {
        console.warn('[mcp:oauth] token exchange rejected — code already used');
        return tokenError(res, 'invalid_grant', 'Authorization code already used');
      }
      console.log('[mcp:oauth] issued access token');
      return res.json(issueTokens(clientId));
    }

    if (grant_type === 'refresh_token') {
      const entry = verify(req.body.refresh_token, 'rt');
      if (!entry || entry.cid !== clientId) {
        console.warn('[mcp:oauth] refresh rejected — invalid refresh_token/client_id');
        return tokenError(res, 'invalid_grant', 'Invalid or expired refresh token');
      }
      console.log('[mcp:oauth] refreshed access token');
      return res.json(issueTokens(clientId));
    }

    return tokenError(res, 'unsupported_grant_type');
  });
}
