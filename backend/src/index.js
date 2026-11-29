import express from 'express';
import cors from 'cors';
import session from 'express-session';
import { VIDEOS_DIR } from './services/storage.js';
import { listManifests } from './services/storage.js';
import { downloadAndProcess } from './services/pipeline.js';
import { initRetryQueue } from './services/retryQueue.js';
import videosRouter from './routes/videos.js';
import notesRouter from './routes/notes.js';
import accountsRouter from './routes/accounts.js';
import settingsRouter from './routes/settings.js';
import importBookmarksRouter from './routes/importBookmarks.js';
import authRouter from './routes/auth.js';
import shareRouter from './routes/share.js';
import metaRouter from './routes/meta.js';
import analyticsRouter from './routes/analytics.js';
import apiKeysRouter from './routes/apiKeys.js';
import quickAddRouter from './routes/quickAdd.js';
import referencesRouter from './routes/references.js';
import mcpApprovalRouter from './routes/mcpApproval.js';
import { requireAuth, requireSessionOrApiKey, requireSessionOrInternal } from './middleware/auth.js';
import { scheduleMetaRefresh } from './services/metaSync.js';
import { coversDir } from './services/covers.js';
import { SqliteSessionStore } from './services/sessionStore.js';

// Initialise DB (side-effect import creates tables)
import './services/db.js';

const app = express();
const PORT = 3001;

app.set('trust proxy', 1);

const corsOrigin = process.env.CORS_ORIGIN || 'http://localhost:5173';
if (corsOrigin) {
  app.use(cors({ origin: corsOrigin, credentials: true }));
}

app.use(session({
  store: new SqliteSessionStore(),
  secret: process.env.SESSION_SECRET || 'dev-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
  },
}));

app.use(express.json({ limit: '10mb' }));

// Health check — public, no auth
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Auth routes are public
app.use('/api/auth', authRouter);

// Share routes are public (no auth required)
app.use('/api/share', shareRouter);

// Share-sheet endpoint: accepts an API key as well as a session
app.use('/api/quick-add', requireSessionOrApiKey, quickAddRouter);

// Reference saves: the browser uses the session, the MCP server uses the
// internal bearer stored in the database. Mounted before the global session
// gate so that bearer is actually consulted.
app.use('/api/references', requireSessionOrInternal, referencesRouter);

// Everything else requires authentication
app.use('/api', requireAuth);
app.use('/media', requireAuth);

// Covers are copied off the Instagram CDN (those URLs expire). Mount this
// before the general /media static so /media/ig-covers/* is the data-volume copy.
app.use('/media/ig-covers', express.static(coversDir()));
app.use('/media', express.static(VIDEOS_DIR));

app.use('/api/videos/import-bookmarks', importBookmarksRouter);
app.use('/api/videos', videosRouter);
app.use('/api/notes', notesRouter);
app.use('/api/accounts', accountsRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/api-keys', apiKeysRouter);
app.use('/api/mcp-approval', mcpApprovalRouter);
app.use('/api/meta', metaRouter);
app.use('/api/analytics', analyticsRouter);

app.listen(PORT, async () => {
  console.log(`Backend running on http://localhost:${PORT}`);

  // Re-queue videos left in pending/processing by the previous run. They go
  // into the paced queue (one at a time per platform), not out all at once.
  try {
    const manifests = await listManifests();
    const stuck = manifests.filter((m) => (m.status === 'pending' || m.status === 'processing') && m.url);
    if (stuck.length > 0) {
      console.log(`[startup] Re-queueing ${stuck.length} unfinished video(s) (paced)`);
      for (const m of stuck) downloadAndProcess(m.id, m.url, m.retryCount ?? 0);
    }
  } catch (err) {
    console.error('[startup] Auto-retry scan failed:', err.message);
  }

  // Schedule exponential-backoff retries for previously-failed downloads.
  await initRetryQueue();

  // Schedule daily Instagram Graph API token refresh + insights sync.
  scheduleMetaRefresh();
});
