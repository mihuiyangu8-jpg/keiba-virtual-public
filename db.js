'use strict';
/**
 * Persistence layer with two backends behind one async API:
 *
 *  - Turso (libSQL cloud): used when BOTH TURSO_DATABASE_URL and
 *    TURSO_AUTH_TOKEN are set. Data lives in Turso, so the app host's
 *    disk can be ephemeral (e.g. Render free plan) without losing
 *    registered users / bets / posts. Implemented over the libSQL
 *    HTTP pipeline API (POST {url}/v2/pipeline) using Node's built-in
 *    fetch — no external dependencies.
 *  - Local fallback: when the Turso env vars are not set, uses SQLite
 *    via Node's built-in node:sqlite (Node >= 22.5), file under
 *    DATA_DIR. For local development and tests; no Turso account needed.
 *
 * Async API (all return Promises):
 *   await initDb()               — create tables (call once at startup)
 *   await run(sql, ...params)    — { lastInsertRowid, changes }
 *   await get(sql, ...params)    — row object or null
 *   await all(sql, ...params)    — array of row objects
 * SQL uses positional `?` placeholders on both backends.
 */
const fs = require('fs');
const path = require('path');

const TURSO_URL_RAW = process.env.TURSO_DATABASE_URL || '';
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
const useTurso = Boolean(TURSO_URL_RAW && TURSO_TOKEN);
const partiallyConfigured = Boolean(TURSO_URL_RAW) !== Boolean(TURSO_TOKEN);
const backend = useTurso ? 'turso' : 'local';

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'keiba-virtual.sqlite');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nickname TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    bio TEXT DEFAULT '',
    balance INTEGER NOT NULL DEFAULT 100000,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS races (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    venue TEXT DEFAULT '',
    race_no INTEGER DEFAULT 0,
    name TEXT DEFAULT '',
    post_time TEXT DEFAULT '',
    distance TEXT DEFAULT '',
    surface TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'scheduled',
    finish_json TEXT DEFAULT '',
    payouts_json TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS entries (
    race_id TEXT NOT NULL,
    horse_no INTEGER NOT NULL,
    frame INTEGER DEFAULT 0,
    horse_name TEXT DEFAULT '',
    jockey TEXT DEFAULT '',
    win_odds REAL DEFAULT 0,
    place_odds REAL DEFAULT 0,
    popularity INTEGER DEFAULT 0,
    PRIMARY KEY (race_id, horse_no)
  )`,
  `CREATE TABLE IF NOT EXISTS bets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    race_id TEXT NOT NULL,
    post_id INTEGER,
    type TEXT NOT NULL,
    combos_json TEXT NOT NULL,
    stake_per_combo INTEGER NOT NULL,
    total_stake INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    payout INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    race_id TEXT,
    bet_id INTEGER,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS likes (
    post_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (post_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER,
    race_id TEXT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_races_date ON races(date)`,
  `CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at)`,
];

/* ---------------- Turso (libSQL HTTP pipeline) backend ---------------- */

function tursoBaseUrl() {
  let u = TURSO_URL_RAW.trim();
  if (u.startsWith('libsql://')) u = 'https://' + u.slice('libsql://'.length);
  else if (u.startsWith('wss://')) u = 'https://' + u.slice('wss://'.length);
  else if (u.startsWith('ws://')) u = 'http://' + u.slice('ws://'.length);
  return u.replace(/\/+$/, '');
}

function toTursoValue(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
  if (typeof v === 'number') {
    return Number.isInteger(v)
      ? { type: 'integer', value: String(v) }
      : { type: 'float', value: v };
  }
  if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
  return { type: 'text', value: String(v) };
}

function fromTursoValue(v) {
  if (!v || v.type === 'null') return null;
  if (v.type === 'integer') return Number(v.value);
  if (v.type === 'float') return typeof v.value === 'number' ? v.value : Number(v.value);
  if (v.type === 'blob') return v.value; // base64 string; not used by this app
  return v.value;
}

/** Execute statements through one pipeline request; returns per-statement results. */
async function tursoPipeline(stmts) {
  const requests = stmts.map((s) => ({
    type: 'execute',
    stmt: { sql: s.sql, args: (s.params || []).map(toTursoValue) },
  }));
  requests.push({ type: 'close' });
  let res;
  try {
    res = await fetch(`${tursoBaseUrl()}/v2/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TURSO_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new Error(
      `Tursoへの接続に失敗しました (TURSO_DATABASE_URL=${tursoBaseUrl()}): ${e.message}。` +
      'URLとネットワークを確認してください。'
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`TursoがHTTP ${res.status} を返しました: ${text.slice(0, 300)}。TURSO_AUTH_TOKENが正しいか確認してください。`);
  }
  const data = await res.json();
  const out = [];
  for (let i = 0; i < stmts.length; i++) {
    const r = (data.results || [])[i];
    if (!r || r.type === 'error') {
      const msg = (r && r.error && r.error.message) || 'unknown error';
      throw new Error(`TursoでSQLエラーが発生しました: ${msg} (sql: ${stmts[i].sql.slice(0, 80)}...)`);
    }
    const result = r.response && r.response.result ? r.response.result : {};
    const cols = (result.cols || []).map((c) => c.name);
    const rows = (result.rows || []).map((row) => {
      const obj = {};
      row.forEach((cell, idx) => { obj[cols[idx]] = fromTursoValue(cell); });
      return obj;
    });
    out.push({
      rows,
      lastInsertRowid: result.last_insert_rowid != null ? Number(result.last_insert_rowid) : null,
      changes: result.affected_row_count || 0,
    });
  }
  return out;
}

/* ---------------- Local node:sqlite backend ---------------- */

let localDb = null;
function getLocalDb() {
  if (localDb) return localDb;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (e) {
    console.error('node:sqlite is not available. Please use Node.js >= 22.5 (recommended: Node 24).');
    throw e;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  localDb = new DatabaseSync(DB_PATH);
  localDb.exec('PRAGMA journal_mode = WAL;');
  return localDb;
}

/* ---------------- Unified async API ---------------- */

async function initDb() {
  if (partiallyConfigured) {
    throw new Error(
      'TURSO_DATABASE_URL と TURSO_AUTH_TOKEN は両方とも設定してください（片方だけでは起動できません）。' +
      'Tursoを使わない場合は両方とも未設定にしてください（ローカルSQLiteにフォールバックします）。'
    );
  }
  if (useTurso) {
    // One pipeline request carrying all CREATE statements; this also
    // proves connectivity + token validity at startup with a clear error.
    await tursoPipeline(SCHEMA.map((sql) => ({ sql, params: [] })));
    console.log(`[db] backend: Turso (${tursoBaseUrl()})`);
  } else {
    const db = getLocalDb();
    for (const sql of SCHEMA) db.exec(sql);
    console.log(`[db] backend: local SQLite (${DB_PATH})`);
  }
}

async function run(sql, ...params) {
  if (useTurso) {
    const [r] = await tursoPipeline([{ sql, params }]);
    return { lastInsertRowid: r.lastInsertRowid, changes: r.changes };
  }
  const info = getLocalDb().prepare(sql).run(...params);
  return { lastInsertRowid: Number(info.lastInsertRowid), changes: Number(info.changes) };
}

async function get(sql, ...params) {
  if (useTurso) {
    const [r] = await tursoPipeline([{ sql, params }]);
    return r.rows[0] || null;
  }
  return getLocalDb().prepare(sql).get(...params) || null;
}

async function all(sql, ...params) {
  if (useTurso) {
    const [r] = await tursoPipeline([{ sql, params }]);
    return r.rows;
  }
  return getLocalDb().prepare(sql).all(...params);
}

module.exports = { initDb, run, get, all, backend, DATA_DIR, DB_PATH };
