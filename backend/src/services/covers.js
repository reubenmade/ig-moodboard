import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { mkdir, writeFile, access } from 'fs/promises';
import { constants } from 'fs';

const DEFAULT_DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../data');

export function dataDir() {
  return process.env.DB_PATH ? dirname(process.env.DB_PATH) : DEFAULT_DATA_DIR;
}

export function coversDir() {
  return join(dataDir(), 'ig-covers');
}

export async function coverFileExists(relativePath) {
  if (!relativePath) return false;
  try {
    await access(join(dataDir(), relativePath), constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function extensionFor(contentType, url) {
  const type = (contentType || '').toLowerCase();
  if (type.includes('png')) return 'png';
  if (type.includes('webp')) return 'webp';
  if (type.includes('gif')) return 'gif';
  if (type.includes('jpeg') || type.includes('jpg')) return 'jpg';
  const clean = (url || '').split('?')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'png';
  if (clean.endsWith('.webp')) return 'webp';
  return 'jpg';
}

// Download a CDN cover and return a path relative to the data directory
// (`ig-covers/<id>.<ext>`). The caller stores that path; the CDN URL expires.
export async function persistRemoteCover(mediaId, url) {
  if (!mediaId || !url) return null;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cover HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 32) throw new Error('cover response was empty');
  const ext = extensionFor(res.headers.get('content-type'), url);
  const dir = coversDir();
  await mkdir(dir, { recursive: true });
  const filename = `${mediaId}.${ext}`;
  await writeFile(join(dir, filename), buf);
  return `ig-covers/${filename}`;
}
