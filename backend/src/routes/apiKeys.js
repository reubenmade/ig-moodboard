import { Router } from 'express';
import { listApiKeys, deleteApiKey } from '../services/db.js';
import { createApiKey } from '../services/apiKeys.js';

// Managing keys requires a logged-in session (mounted behind requireAuth),
// so a leaked key can't be used to mint more keys.
const router = Router();

router.get('/', (req, res) => {
  res.json(listApiKeys());
});

router.post('/', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60) || 'iPhone share sheet';
  res.status(201).json(createApiKey(name));
});

router.delete('/:id', (req, res) => {
  if (!deleteApiKey(req.params.id)) return res.status(404).json({ error: 'Key not found' });
  res.json({ ok: true });
});

export default router;
