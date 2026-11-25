import { randomBytes, randomUUID, createHash } from 'crypto';
import { insertApiKey, findApiKeyByHash, touchApiKey } from './db.js';

const KEY_PREFIX = 'vsp_';

const hashKey = (key) => createHash('sha256').update(key).digest('hex');

/** Create a key. The plaintext is returned once and never stored. */
export function createApiKey(name) {
  const key = KEY_PREFIX + randomBytes(24).toString('base64url');
  const id = randomUUID();
  insertApiKey({ id, name, key_hash: hashKey(key), prefix: key.slice(0, KEY_PREFIX.length + 4) });
  return { id, name, key };
}

/** Pull a key from `Authorization: Bearer …` or `X-API-Key`. Never from the query string. */
export function keyFromRequest(req) {
  const auth = req.get('authorization');
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  const header = req.get('x-api-key');
  return header ? header.trim() : null;
}

/** Returns the key's row if the request carries a valid key, else null. */
export function verifyApiKey(req) {
  const key = keyFromRequest(req);
  if (!key || !key.startsWith(KEY_PREFIX)) return null;
  // Lookup is by SHA-256 of a 192-bit random key, so a timing side channel on the
  // index lookup reveals nothing useful about any valid key.
  const row = findApiKeyByHash(hashKey(key));
  if (row) touchApiKey(row.id);
  return row;
}
