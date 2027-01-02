/* ==========================================================================
   2027 365-Day Savings Challenge — Multi-User SQLite Database Layer
   Tables: users, sessions, tiles (per user), settings (per user).
   Uses Node's built-in node:sqlite (DatabaseSync) for zero-config storage.
   ========================================================================== */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, 'savings.db');
const TOTAL_TILES = 365;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Ensure parent directory exists when DB_PATH points to a persistent disk mount
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

/* --------------------------------------------------------------------------
   Transaction & Hashing Helpers
   -------------------------------------------------------------------------- */
function runInTransaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction already ended
    }
    throw err;
  }
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

/* --------------------------------------------------------------------------
   Schema Initialization & Safe Migration from Legacy Single-User DB
   -------------------------------------------------------------------------- */
function tableHasColumn(tableName, columnName) {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.some((r) => r.name === columnName);
}

function tableExists(tableName) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  return Boolean(row);
}

function migrateLegacySingleUserSchemaIfNeeded() {
  const hasLegacyTiles = tableExists('tiles') && !tableHasColumn('tiles', 'user_id');
  const hasLegacySettings = tableExists('settings') && !tableHasColumn('settings', 'user_id');

  if (!hasLegacyTiles && !hasLegacySettings) return;

  // Back up any completed legacy rows before upgrading to multi-user tables
  if (hasLegacyTiles) {
    const completed = db.prepare('SELECT day_number, amount, is_completed, completed_date, note FROM tiles WHERE is_completed = 1').all();
    if (completed.length > 0) {
      const legacySettings = hasLegacySettings
        ? db.prepare('SELECT key, value FROM settings').all()
        : [];
      const backupPath = path.join(__dirname, 'legacy-single-user-backup.json');
      fs.writeFileSync(
        backupPath,
        JSON.stringify({ exportedAt: new Date().toISOString(), tiles: completed, settings: legacySettings }, null, 2),
        'utf8'
      );
      console.log(`Legacy single-user data backed up to ${backupPath}`);
    }
  }

  runInTransaction(() => {
    if (hasLegacyTiles) db.exec('DROP TABLE tiles;');
    if (hasLegacySettings) db.exec('DROP TABLE settings;');
  });
}

function initDatabase() {
  migrateLegacySingleUserSchemaIfNeeded();

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      google_sub TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      picture TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      last_login_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tiles (
      user_id INTEGER NOT NULL,
      day_number INTEGER NOT NULL CHECK (day_number BETWEEN 1 AND ${TOTAL_TILES}),
      amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND ${TOTAL_TILES}),
      is_completed BOOLEAN NOT NULL DEFAULT 0 CHECK (is_completed IN (0, 1)),
      completed_date TEXT,
      note TEXT DEFAULT '',
      PRIMARY KEY (user_id, day_number),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS settings (
      user_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      PRIMARY KEY (user_id, key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS mobile_auth_codes (
      code_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Clean up any expired sessions & mobile auth codes on boot
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('DELETE FROM mobile_auth_codes WHERE expires_at <= ?').run(now);
}

initDatabase();

/* --------------------------------------------------------------------------
   Row Normalizers
   -------------------------------------------------------------------------- */
function normalizeUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    email: String(row.email || ''),
    name: String(row.name || 'Saver'),
    picture: String(row.picture || '')
  };
}

function normalizeTile(row) {
  if (!row) return null;
  return {
    day_number: Number(row.day_number),
    amount: Number(row.amount),
    is_completed: Boolean(row.is_completed),
    completed_date: row.completed_date || null,
    note: typeof row.note === 'string' ? row.note : ''
  };
}

/* --------------------------------------------------------------------------
   Prepared Statements
   -------------------------------------------------------------------------- */
const stmtFindUserBySub = db.prepare(`
  SELECT id, google_sub, email, name, picture
  FROM users
  WHERE google_sub = ?
`);

const stmtInsertUser = db.prepare(`
  INSERT INTO users (google_sub, email, name, picture, created_at, last_login_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const stmtUpdateUserLogin = db.prepare(`
  UPDATE users
  SET email = ?, name = ?, picture = ?, last_login_at = ?
  WHERE id = ?
`);

const stmtSeedTile = db.prepare(`
  INSERT OR IGNORE INTO tiles (user_id, day_number, amount, is_completed, completed_date, note)
  VALUES (?, ?, ?, 0, NULL, '')
`);

const stmtSeedSetting = db.prepare(`
  INSERT OR IGNORE INTO settings (user_id, key, value)
  VALUES (?, ?, ?)
`);

const stmtInsertSession = db.prepare(`
  INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
  VALUES (?, ?, ?, ?)
`);

const stmtGetSessionUser = db.prepare(`
  SELECT u.id, u.email, u.name, u.picture, s.expires_at
  FROM sessions s
  JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = ?
`);

const stmtDeleteSession = db.prepare(`
  DELETE FROM sessions WHERE token_hash = ?
`);

const stmtDeleteExpiredSessions = db.prepare(`
  DELETE FROM sessions WHERE expires_at <= ?
`);

const stmtInsertMobileCode = db.prepare(`
  INSERT INTO mobile_auth_codes (code_hash, user_id, expires_at)
  VALUES (?, ?, ?)
`);

const stmtFindMobileCode = db.prepare(`
  SELECT code_hash, user_id, expires_at
  FROM mobile_auth_codes
  WHERE code_hash = ?
`);

const stmtDeleteMobileCode = db.prepare(`
  DELETE FROM mobile_auth_codes WHERE code_hash = ?
`);

const stmtDeleteExpiredMobileCodes = db.prepare(`
  DELETE FROM mobile_auth_codes WHERE expires_at <= ?
`);

const stmtSelectAllTiles = db.prepare(`
  SELECT day_number, amount, is_completed, completed_date, note
  FROM tiles
  WHERE user_id = ?
  ORDER BY day_number ASC
`);

const stmtSelectTileByDay = db.prepare(`
  SELECT day_number, amount, is_completed, completed_date, note
  FROM tiles
  WHERE user_id = ? AND day_number = ?
`);

const stmtCompleteTile = db.prepare(`
  UPDATE tiles
  SET is_completed = 1, completed_date = ?, note = ?
  WHERE user_id = ? AND day_number = ?
`);

const stmtUpdateTileNote = db.prepare(`
  UPDATE tiles
  SET note = ?
  WHERE user_id = ? AND day_number = ? AND is_completed = 1
`);

const stmtUndoTile = db.prepare(`
  UPDATE tiles
  SET is_completed = 0, completed_date = NULL, note = ''
  WHERE user_id = ? AND day_number = ?
`);

const stmtResetUserTiles = db.prepare(`
  UPDATE tiles
  SET is_completed = 0, completed_date = NULL, note = ''
  WHERE user_id = ?
`);

const stmtSelectUserSettings = db.prepare(`
  SELECT key, value FROM settings WHERE user_id = ? ORDER BY key ASC
`);

const stmtUpsertSetting = db.prepare(`
  INSERT INTO settings (user_id, key, value)
  VALUES (?, ?, ?)
  ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
`);

/* --------------------------------------------------------------------------
   User & Session Helpers
   -------------------------------------------------------------------------- */
function seedUserDefaults(userId) {
  for (let day = 1; day <= TOTAL_TILES; day++) {
    stmtSeedTile.run(userId, day, day);
  }
  stmtSeedSetting.run(userId, 'theme', 'dark');
  stmtSeedSetting.run(userId, 'upi_id', '');
}

function upsertGoogleUser({ sub, email, name, picture }) {
  const nowISO = new Date().toISOString();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(name || cleanEmail.split('@')[0] || 'Saver').trim().slice(0, 100);
  const cleanPicture = String(picture || '').trim().slice(0, 500);

  return runInTransaction(() => {
    const existing = stmtFindUserBySub.get(sub);
    if (existing) {
      stmtUpdateUserLogin.run(cleanEmail, cleanName, cleanPicture, nowISO, existing.id);
      seedUserDefaults(existing.id);
      return normalizeUser({ id: existing.id, email: cleanEmail, name: cleanName, picture: cleanPicture });
    }

    const result = stmtInsertUser.run(sub, cleanEmail, cleanName, cleanPicture, nowISO, nowISO);
    const userId = Number(result.lastInsertRowid);
    seedUserDefaults(userId);
    return normalizeUser({ id: userId, email: cleanEmail, name: cleanName, picture: cleanPicture });
  });
}

function createSession(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const nowMs = Date.now();
  const expiresAt = nowMs + SESSION_TTL_MS;

  stmtDeleteExpiredSessions.run(nowMs);
  stmtInsertSession.run(tokenHash, userId, expiresAt, new Date(nowMs).toISOString());

  return { token: rawToken, expiresAt };
}

function getUserBySessionToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashToken(rawToken);
  const row = stmtGetSessionUser.get(tokenHash);
  if (!row) return null;

  if (Number(row.expires_at) <= Date.now()) {
    stmtDeleteSession.run(tokenHash);
    return null;
  }

  return normalizeUser(row);
}

function deleteSession(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return;
  stmtDeleteSession.run(hashToken(rawToken));
}

function createMobileAuthCode(userId) {
  const rawCode = crypto.randomBytes(32).toString('hex');
  const codeHash = hashToken(rawCode);
  const nowMs = Date.now();
  const expiresAt = nowMs + 60 * 1000; // 60 seconds, single-use

  stmtDeleteExpiredMobileCodes.run(nowMs);
  stmtInsertMobileCode.run(codeHash, userId, expiresAt);
  return rawCode;
}

function consumeMobileAuthCode(rawCode) {
  if (!rawCode || typeof rawCode !== 'string') return null;
  const codeHash = hashToken(rawCode);

  return runInTransaction(() => {
    const row = stmtFindMobileCode.get(codeHash);
    if (!row) return null;
    stmtDeleteMobileCode.run(codeHash);
    if (Number(row.expires_at) <= Date.now()) return null;
    return Number(row.user_id);
  });
}

/* --------------------------------------------------------------------------
   Per-User Tile & Setting Query Helpers
   -------------------------------------------------------------------------- */
function getAllTiles(userId) {
  return stmtSelectAllTiles.all(userId).map(normalizeTile);
}

function getTileByDay(userId, dayNumber) {
  return normalizeTile(stmtSelectTileByDay.get(userId, dayNumber));
}

function completeTile(userId, dayNumber, completedDate, note = '') {
  stmtCompleteTile.run(completedDate, note, userId, dayNumber);
  return getTileByDay(userId, dayNumber);
}

function updateTileNote(userId, dayNumber, note = '') {
  const result = stmtUpdateTileNote.run(note, userId, dayNumber);
  if (result.changes === 0) return null;
  return getTileByDay(userId, dayNumber);
}

function undoTile(userId, dayNumber) {
  stmtUndoTile.run(userId, dayNumber);
  return getTileByDay(userId, dayNumber);
}

function bulkCompleteTiles(userId, days, completedDate, note = '') {
  return runInTransaction(() => {
    const updated = [];
    for (const day of days) {
      stmtCompleteTile.run(completedDate, note, userId, day);
      updated.push(getTileByDay(userId, day));
    }
    return updated;
  });
}

function resetAllTiles(userId) {
  runInTransaction(() => {
    stmtResetUserTiles.run(userId);
  });
  return getAllTiles(userId);
}

function getSettings(userId) {
  const rows = stmtSelectUserSettings.all(userId);
  const settings = { upi_id: '', theme: 'dark' };
  for (const row of rows) {
    settings[row.key] = row.value ?? '';
  }
  if (settings.theme !== 'light' && settings.theme !== 'dark') {
    settings.theme = 'dark';
  }
  return settings;
}

function updateSettings(userId, entries) {
  runInTransaction(() => {
    for (const [key, value] of Object.entries(entries)) {
      stmtUpsertSetting.run(userId, key, String(value ?? ''));
    }
  });
  return getSettings(userId);
}

function importBackup(userId, { tilesToRestore, settingsToRestore }) {
  return runInTransaction(() => {
    stmtResetUserTiles.run(userId);

    for (const tile of tilesToRestore) {
      stmtCompleteTile.run(tile.completed_date, tile.note, userId, tile.day_number);
    }

    if (settingsToRestore && typeof settingsToRestore === 'object') {
      for (const [key, value] of Object.entries(settingsToRestore)) {
        stmtUpsertSetting.run(userId, key, String(value ?? ''));
      }
    }

    return {
      restoredCount: tilesToRestore.length,
      tiles: getAllTiles(userId),
      settings: getSettings(userId)
    };
  });
}

function closeDatabase() {
  try {
    db.close();
  } catch {
    // Already closed
  }
}

module.exports = {
  DB_PATH,
  TOTAL_TILES,
  SESSION_TTL_MS,
  upsertGoogleUser,
  createSession,
  getUserBySessionToken,
  deleteSession,
  createMobileAuthCode,
  consumeMobileAuthCode,
  getAllTiles,
  getTileByDay,
  completeTile,
  updateTileNote,
  undoTile,
  bulkCompleteTiles,
  resetAllTiles,
  getSettings,
  updateSettings,
  importBackup,
  closeDatabase
};
