import { Router } from 'express';
import {
  ExternalSaveError,
  saveExternalPost,
  getExternalPost,
  updateExternalPost,
  tagExternalPost,
  listExternalPosts,
  searchExternalPosts,
  getHiddenTags,
  setHiddenTags,
} from '../services/externalSaves.js';

const router = Router();

function sendError(res, err) {
  if (err instanceof ExternalSaveError) return res.status(err.status).json({ error: err.message });
  console.error('[references]', err);
  return res.status(500).json({ error: 'Reference save failed' });
}

function flag(value) {
  return value === true || value === '1' || value === 'true';
}

// GET /api/references/settings — tags hidden from the main reference view
router.get('/settings', (req, res) => {
  res.json({ hiddenTags: getHiddenTags() });
});

// PUT /api/references/settings — { hide: ['brand-deals'], unhide: ['chatgpt'] }
router.put('/settings', (req, res) => {
  try {
    const hiddenTags = setHiddenTags({ hide: req.body?.hide, unhide: req.body?.unhide });
    res.json({ hiddenTags });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/references/search?q=
router.get('/search', async (req, res) => {
  try {
    const result = await searchExternalPosts({
      query: req.query.q,
      tag: req.query.tag || undefined,
      includeHidden: flag(req.query.includeHidden),
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/references — main view hides items carrying a hidden tag unless ?tag= or ?includeHidden=1
router.get('/', async (req, res) => {
  try {
    const result = await listExternalPosts({
      tag: req.query.tag || undefined,
      platform: req.query.platform || undefined,
      includeHidden: flag(req.query.includeHidden),
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/references — save by URL. Duplicate normalised URL returns the existing item.
router.post('/', async (req, res) => {
  try {
    const item = await saveExternalPost(req.body || {});
    res.status(item.existing ? 200 : 201).json(item);
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/references/:id
router.get('/:id', async (req, res) => {
  try {
    res.json(await getExternalPost(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/references/:id — notes and manual fields. Pass notes: "" to clear.
router.patch('/:id', async (req, res) => {
  try {
    res.json(await updateExternalPost(req.params.id, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/references/:id/tags — { add: [], remove: [] }
router.post('/:id/tags', async (req, res) => {
  try {
    res.json(await tagExternalPost(req.params.id, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
