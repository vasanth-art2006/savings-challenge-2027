/* ==========================================================================
   2027 365-Day Savings Challenge — Express REST API Server
   Google-only Sign-In (OAuth 2.0 ID token verification) + per-user SQLite.
   ========================================================================== */

'use strict';

require('dotenv').config();

const express = require('express');
const path = require('node:path');
const { OAuth2Client } = require('google-auth-library');
const db = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const IS_GOOGLE_CONFIGURED = Boolean(
  GOOGLE_CLIENT_ID && !GOOGLE_CLIENT_ID.startsWith('your-google-client-id')
);
const COOKIE_NAME = 'sc2027_session';
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';

// Trust reverse proxy headers on cloud hosts (Render, Railway, Fly.io, etc.)
app.set('trust proxy', 1);

const googleClient = IS_GOOGLE_CONFIGURED ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// Middleware
app.use(express.json({ limit: '2mb' }));
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.static(PUBLIC_DIR));

/* --------------------------------------------------------------------------
   Cookie & Auth Helpers
   -------------------------------------------------------------------------- */
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;

  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function getSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[COOKIE_NAME] || null;
}

function setSessionCookie(res, token) {
  const maxAgeSec = Math.floor(db.SESSION_TTL_MS / 1000);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function requireAuth(req, res, next) {
  const token = getSessionToken(req);
  const user = db.getUserBySessionToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in with Google.' });
  }
  req.user = user;
  req.sessionToken = token;
  next();
}

/* --------------------------------------------------------------------------
   Validation Helpers
   -------------------------------------------------------------------------- */
function toLocalISODate(dateObj = new Date()) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isValidISODate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function parseDayParam(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 1 && raw <= db.TOTAL_TILES ? raw : null;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const num = Number(raw);
    return num >= 1 && num <= db.TOTAL_TILES ? num : null;
  }
  return null;
}

function sanitizeNote(note) {
  if (typeof note !== 'string') return '';
  return note.trim().slice(0, 160);
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function isValidUpiId(value) {
  return value === '' || /^[\w.-]+@[\w.-]+$/.test(value);
}

/* --------------------------------------------------------------------------
   Public Health & Authentication Endpoints
   -------------------------------------------------------------------------- */

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    database: 'savings.db',
    auth: 'google',
    googleConfigured: IS_GOOGLE_CONFIGURED
  });
});

// Public client config (Client ID is intentionally public for Google Sign-In)
app.get('/api/auth/config', (_req, res) => {
  res.json({
    configured: IS_GOOGLE_CONFIGURED,
    clientId: IS_GOOGLE_CONFIGURED ? GOOGLE_CLIENT_ID : null
  });
});

// Return current signed-in user profile
app.get('/api/auth/me', (req, res) => {
  const token = getSessionToken(req);
  const user = db.getUserBySessionToken(token);
  if (!user) {
    return res.status(401).json({ authenticated: false, user: null });
  }
  return res.json({ authenticated: true, user });
});

// Verify Google ID Token & create authenticated session
app.post('/api/auth/google', async (req, res) => {
  if (!IS_GOOGLE_CONFIGURED || !googleClient) {
    return res.status(503).json({
      error: 'Google Sign-In is not configured yet. Set GOOGLE_CLIENT_ID in .env and restart the server.'
    });
  }

  const credential = req.body && typeof req.body.credential === 'string' ? req.body.credential.trim() : '';
  if (!credential) {
    return res.status(400).json({ error: 'Missing Google sign-in credential.' });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();

    if (!payload || !payload.sub || !payload.email) {
      return res.status(401).json({ error: 'Invalid Google account token.' });
    }
    if (payload.email_verified === false) {
      return res.status(401).json({ error: 'Your Google email address must be verified.' });
    }

    const user = db.upsertGoogleUser({
      sub: payload.sub,
      email: payload.email,
      name: payload.name || payload.given_name || payload.email.split('@')[0],
      picture: payload.picture || ''
    });

    const session = db.createSession(user.id);
    setSessionCookie(res, session.token);

    const payloadOut = { authenticated: true, user };
    if (req.body && req.body.forMobile === true) {
      payloadOut.mobileCode = db.createMobileAuthCode(user.id);
    }

    return res.json(payloadOut);
  } catch (err) {
    console.error('Google token verification failed:', err.message);
    return res.status(401).json({ error: 'Google sign-in could not be verified. Please try again.' });
  }
});

// Single-use handoff for the Android app (sets session cookie inside WebView)
app.get('/api/auth/mobile-exchange', (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  const userId = db.consumeMobileAuthCode(code);
  if (!userId) {
    return res.redirect('/?authError=expired');
  }

  const session = db.createSession(userId);
  setSessionCookie(res, session.token);
  return res.redirect('/');
});

// Dedicated Chrome Custom Tab page for Android app Google Sign-In
app.get('/mobile-login', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'mobile-login.html'));
});

// Sign out (delete session in DB & clear cookie)
app.post('/api/auth/logout', (req, res) => {
  const token = getSessionToken(req);
  if (token) db.deleteSession(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

/* --------------------------------------------------------------------------
   Protected Per-User REST API Endpoints (requireAuth)
   -------------------------------------------------------------------------- */

// GET /api/tiles — Fetch all 365 tiles for the signed-in user
app.get('/api/tiles', requireAuth, (req, res) => {
  const tiles = db.getAllTiles(req.user.id);
  res.json({ tiles });
});

// POST /api/tiles/bulk-complete — Complete multiple tiles in one transaction
app.post('/api/tiles/bulk-complete', requireAuth, (req, res) => {
  const { days, completed_date, note } = req.body || {};

  if (!Array.isArray(days) || days.length === 0) {
    return res.status(400).json({ error: 'Please provide a non-empty array of day numbers in "days".' });
  }

  const uniqueDays = [];
  const seen = new Set();
  for (const rawDay of days) {
    const d = parseDayParam(rawDay);
    if (!d) {
      return res.status(400).json({ error: `Invalid day number "${rawDay}". Must be an integer from 1 to ${db.TOTAL_TILES}.` });
    }
    if (!seen.has(d)) {
      seen.add(d);
      uniqueDays.push(d);
    }
  }

  const finalDate = completed_date
    ? (isValidISODate(completed_date) ? completed_date : null)
    : toLocalISODate();

  if (!finalDate) {
    return res.status(400).json({ error: 'Invalid "completed_date". Use YYYY-MM-DD format.' });
  }

  const cleanNote = sanitizeNote(note);
  const updatedTiles = db.bulkCompleteTiles(req.user.id, uniqueDays, finalDate, cleanNote);
  const totalAmount = updatedTiles.reduce((sum, t) => sum + t.amount, 0);

  res.json({
    message: `Completed ${updatedTiles.length} tile(s).`,
    count: updatedTiles.length,
    totalAmount,
    tiles: updatedTiles
  });
});

// POST /api/tiles/:day/complete — Mark one tile as finished
app.post('/api/tiles/:day/complete', requireAuth, (req, res) => {
  const day = parseDayParam(req.params.day);
  if (!day) {
    return res.status(400).json({ error: `Invalid day parameter. Must be 1 to ${db.TOTAL_TILES}.` });
  }

  const { completed_date, note } = req.body || {};
  const finalDate = completed_date
    ? (isValidISODate(completed_date) ? completed_date : null)
    : toLocalISODate();

  if (!finalDate) {
    return res.status(400).json({ error: 'Invalid "completed_date". Use YYYY-MM-DD format.' });
  }

  const cleanNote = sanitizeNote(note);
  const tile = db.completeTile(req.user.id, day, finalDate, cleanNote);
  res.json({ tile });
});

// PATCH /api/tiles/:day/note — Update note on an already-completed tile
app.patch('/api/tiles/:day/note', requireAuth, (req, res) => {
  const day = parseDayParam(req.params.day);
  if (!day) {
    return res.status(400).json({ error: `Invalid day parameter. Must be 1 to ${db.TOTAL_TILES}.` });
  }

  const cleanNote = sanitizeNote(req.body?.note);
  const tile = db.updateTileNote(req.user.id, day, cleanNote);
  if (!tile) {
    return res.status(404).json({ error: `Tile #${day} is not completed yet.` });
  }

  res.json({ tile });
});

// POST /api/tiles/:day/undo — Revert a tile back to uncompleted
app.post('/api/tiles/:day/undo', requireAuth, (req, res) => {
  const day = parseDayParam(req.params.day);
  if (!day) {
    return res.status(400).json({ error: `Invalid day parameter. Must be 1 to ${db.TOTAL_TILES}.` });
  }

  const tile = db.undoTile(req.user.id, day);
  res.json({ tile });
});

// GET /api/settings — Retrieve saved settings for signed-in user
app.get('/api/settings', requireAuth, (req, res) => {
  res.json({ settings: db.getSettings(req.user.id) });
});

// PUT /api/settings — Update saved settings for signed-in user
app.put('/api/settings', requireAuth, (req, res) => {
  const body = req.body || {};
  const updates = {};

  if (Object.prototype.hasOwnProperty.call(body, 'upi_id')) {
    const cleanUpi = typeof body.upi_id === 'string' ? body.upi_id.trim() : '';
    if (!isValidUpiId(cleanUpi)) {
      return res.status(400).json({ error: 'Invalid UPI ID format (example: yourname@okaxis).' });
    }
    updates.upi_id = cleanUpi;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'theme')) {
    if (body.theme !== 'dark' && body.theme !== 'light') {
      return res.status(400).json({ error: 'Theme must be either "dark" or "light".' });
    }
    updates.theme = body.theme;
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: 'No valid settings provided (allowed: upi_id, theme).' });
  }

  const settings = db.updateSettings(req.user.id, updates);
  res.json({ settings });
});

// GET /api/backup/export?format=json|csv — Export signed-in user's progress
app.get('/api/backup/export', requireAuth, (req, res) => {
  const format = String(req.query.format || 'json').toLowerCase();
  const tiles = db.getAllTiles(req.user.id);
  const settings = db.getSettings(req.user.id);
  const dateStamp = toLocalISODate();

  if (format === 'csv') {
    const lines = ['day_number,amount,status,completed_date,note'];
    for (const tile of tiles) {
      lines.push([
        tile.day_number,
        tile.amount,
        tile.is_completed ? 'Completed' : 'Remaining',
        tile.completed_date || '',
        escapeCsvCell(tile.note)
      ].join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="savings-challenge-2027-${dateStamp}.csv"`);
    return res.send(lines.join('\r\n'));
  }

  if (format !== 'json') {
    return res.status(400).json({ error: 'Unsupported export format. Use "json" or "csv".' });
  }

  const payload = {
    version: 2,
    challenge: '2027 365-Day Savings Challenge',
    account: req.user.email,
    exportedAt: new Date().toISOString(),
    settings,
    tiles
  };

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="savings-challenge-2027-${dateStamp}.json"`);
  return res.send(JSON.stringify(payload, null, 2));
});

// POST /api/backup/import — Restore signed-in user's progress from JSON
app.post('/api/backup/import', requireAuth, (req, res) => {
  const payload = req.body;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'Invalid backup payload: expected a JSON object.' });
  }

  const tilesToRestore = [];

  if (Array.isArray(payload.tiles)) {
    for (const row of payload.tiles) {
      if (!row || typeof row !== 'object' || !row.is_completed) continue;
      const dayNum = parseDayParam(row.day_number);
      if (!dayNum) continue;
      const dateStr = isValidISODate(row.completed_date) ? row.completed_date : toLocalISODate();
      tilesToRestore.push({
        day_number: dayNum,
        completed_date: dateStr,
        note: sanitizeNote(row.note)
      });
    }
  } else if (payload.completedTiles && typeof payload.completedTiles === 'object' && !Array.isArray(payload.completedTiles)) {
    for (const [key, entry] of Object.entries(payload.completedTiles)) {
      const dayNum = parseDayParam(key);
      if (!dayNum || !entry || typeof entry !== 'object') continue;
      const dateStr = isValidISODate(entry.date) ? entry.date : toLocalISODate();
      tilesToRestore.push({
        day_number: dayNum,
        completed_date: dateStr,
        note: sanitizeNote(entry.note)
      });
    }
  } else {
    return res.status(400).json({
      error: 'Invalid backup format: JSON must include a "tiles" array or "completedTiles" object.'
    });
  }

  const settingsToRestore = {};
  const sourceSettings = payload.settings && typeof payload.settings === 'object' ? payload.settings : {};

  const upiCandidate = typeof sourceSettings.upi_id === 'string'
    ? sourceSettings.upi_id.trim()
    : (typeof payload.upiId === 'string' ? payload.upiId.trim() : null);

  if (upiCandidate !== null && isValidUpiId(upiCandidate)) {
    settingsToRestore.upi_id = upiCandidate;
  }

  const themeCandidate = sourceSettings.theme || payload.theme;
  if (themeCandidate === 'dark' || themeCandidate === 'light') {
    settingsToRestore.theme = themeCandidate;
  }

  const result = db.importBackup(req.user.id, { tilesToRestore, settingsToRestore });
  res.json({
    message: `Restored ${result.restoredCount} completed tile(s).`,
    ...result
  });
});

// POST /api/reset — Reset signed-in user's tiles while keeping settings
app.post('/api/reset', requireAuth, (req, res) => {
  const tiles = db.resetAllTiles(req.user.id);
  res.json({ message: 'All progress has been reset.', tiles });
});

// Unknown API route handler
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Serve index.html for root
app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Global error handler
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON request body.' });
  }
  console.error('Server error:', err);
  res.status(500).json({ error: 'Internal server error.' });
});

/* --------------------------------------------------------------------------
   Start Server & Graceful Shutdown
   -------------------------------------------------------------------------- */
const server = app.listen(PORT, HOST, () => {
  console.log(`2027 365-Day Savings Challenge running at http://localhost:${PORT} (listening on ${HOST}:${PORT})`);
  console.log(`SQLite database ready at ${db.DB_PATH}`);
  console.log(
    IS_GOOGLE_CONFIGURED
      ? 'Google Sign-In: ENABLED'
      : 'Google Sign-In: awaiting GOOGLE_CLIENT_ID in .env (see .env.example)'
  );
});

function shutdown() {
  server.close(() => {
    db.closeDatabase();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
