import { Router } from 'express';
import express from 'express';
import { addVideoFromUrl } from './videos.js';

// POST /api/quick-add — add a video from the iOS share sheet (or any script).
// Auth: session or API key (Authorization: Bearer vsp_… / X-API-Key).
// Body: JSON { url } or { text }, form-encoded, or plain text. Whatever is sent,
// the first http(s) link in it is used, because the share sheet often hands over
// a caption with the link inside rather than a bare URL.
const router = Router();

router.use(express.text({ type: 'text/*', limit: '64kb' }));
router.use(express.urlencoded({ extended: false, limit: '64kb' }));

function firstUrl(body) {
  const raw = typeof body === 'string'
    ? body
    : [body?.url, body?.text, body?.input].filter(Boolean).join(' ');
  const match = raw.match(/https?:\/\/[^\s<>"']+/i);
  return match ? match[0].replace(/[).,;!?]+$/, '') : null;
}

router.post('/', async (req, res) => {
  const url = firstUrl(req.body);
  if (!url) {
    return res.status(400).json({ ok: false, message: 'No link found in what was shared.' });
  }
  try {
    const { status, body } = await addVideoFromUrl(url);
    if (status >= 400) return res.status(status).json({ ok: false, message: body.error });
    res.status(status).json({
      ok: true,
      ...body,
      message: body.existing ? 'Already saved.' : 'Saved — downloading now.',
    });
  } catch (err) {
    console.error('[quick-add] failed:', err.message);
    res.status(500).json({ ok: false, message: `Could not save: ${err.message}` });
  }
});

export default router;
