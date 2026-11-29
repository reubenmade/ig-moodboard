import Database from 'better-sqlite3';
import { join } from 'path';

const DB_PATH = process.env.DB_PATH || join(process.cwd(), 'data', 'db.sqlite');
const BACKEND_URL = (process.env.BACKEND_URL || 'http://backend:3001').replace(/\/$/, '');

let cachedToken = null;
let readHandle = null;

function internalToken() {
  if (cachedToken) return cachedToken;
  try {
    readHandle ??= new Database(DB_PATH, { readonly: true, fileMustExist: true });
    const row = readHandle.prepare("SELECT value FROM app_settings WHERE key = 'internal_api_token'").get();
    cachedToken = row?.value || null;
  } catch {
    cachedToken = null;
  }
  return cachedToken;
}

async function callBackend(path, { method = 'GET', body } = {}) {
  const token = internalToken();
  if (!token) {
    return {
      error: 'Reference saves are not initialised. Start the backend once so it can create the database (it stores an internal token there). This MCP process must use the same DB_PATH, then retry.',
    };
  }
  let res;
  try {
    res = await fetch(`${BACKEND_URL}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    return {
      error: `Could not reach the backend at ${BACKEND_URL} (${err.message}). Set BACKEND_URL if the API is not http://backend:3001.`,
    };
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) return { error: data?.error || `Backend responded ${res.status}` };
  return data ?? { error: 'Backend returned an empty response' };
}

function query(params) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') usp.set(key, String(value));
  }
  const text = usp.toString();
  return text ? `?${text}` : '';
}

export function saveExternalPost(args) {
  return callBackend('/api/references', { method: 'POST', body: args });
}

export function tagExternalPost({ id, add, remove }) {
  return callBackend(`/api/references/${encodeURIComponent(id)}/tags`, {
    method: 'POST',
    body: { add, remove },
  });
}

export function updateExternalPost({ id, notes, creatorHandle, caption, title }) {
  return callBackend(`/api/references/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { notes, creatorHandle, caption, title },
  });
}

export function listExternalPosts({ tag, platform, includeHidden, limit } = {}) {
  return callBackend(`/api/references${query({
    tag,
    platform,
    includeHidden: includeHidden ? '1' : undefined,
    limit,
  })}`);
}

export function searchExternalPosts({ query: q, tag, includeHidden, limit } = {}) {
  return callBackend(`/api/references/search${query({
    q,
    tag,
    includeHidden: includeHidden ? '1' : undefined,
    limit,
  })}`);
}

export function getExternalPost(id) {
  return callBackend(`/api/references/${encodeURIComponent(id)}`);
}

export function setHiddenExternalTags({ hide, unhide } = {}) {
  return callBackend('/api/references/settings', { method: 'PUT', body: { hide, unhide } });
}
