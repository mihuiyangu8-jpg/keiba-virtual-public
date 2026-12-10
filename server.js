'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const auth = require('./auth');
const { startRefresher, refreshOnce, jstDate, getStatus } = require('./refresher');
const keiba = require('./keiba');

const PORT = process.env.PORT || 3000;
if (!process.env.SESSION_SECRET) {
  console.warn('[warn] SESSION_SECRET is not set. Set a long random value in production (see README).');
}
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BET_TYPES = {
  win: { label: '単勝', size: 1, ordered: false },
  place: { label: '複勝', size: 1, ordered: false },
  quinella: { label: '馬連', size: 2, ordered: false },
  wide: { label: 'ワイド', size: 2, ordered: false },
  trio: { label: '3連複', size: 3, ordered: false },
  trifecta: { label: '3連単', size: 3, ordered: true },
};

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}
async function currentUser(req) {
  const cookies = auth.parseCookies(req);
  return auth.userFromToken(cookies.session);
}
function publicUser(u) {
  return u ? { id: u.id, nickname: u.nickname, email: u.email, bio: u.bio || '', balance: u.balance } : null;
}
function raceRow(r) {
  return {
    id: r.id, date: r.date, venue: r.venue, raceNo: r.race_no, name: r.name,
    postTime: r.post_time, distance: r.distance, surface: r.surface, status: r.status,
    finish: r.finish_json ? JSON.parse(r.finish_json) : null,
    payouts: r.payouts_json ? JSON.parse(r.payouts_json) : null,
  };
}
async function entriesOf(raceId) {
  const rows = await db.all('SELECT * FROM entries WHERE race_id = ? ORDER BY horse_no', raceId);
  return rows.map((e) => ({ horseNo: e.horse_no, frame: e.frame, horseName: e.horse_name, jockey: e.jockey, winOdds: e.win_odds, placeOdds: e.place_odds, popularity: e.popularity }));
}
function betRow(b) {
  return {
    id: b.id, userId: b.user_id, raceId: b.race_id, postId: b.post_id, type: b.type,
    typeLabel: (BET_TYPES[b.type] || {}).label || b.type,
    combos: JSON.parse(b.combos_json), stakePerCombo: b.stake_per_combo,
    totalStake: b.total_stake, status: b.status, payout: b.payout, createdAt: b.created_at,
  };
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (p === '/health') return sendJson(res, 200, { ok: true, time: new Date().toISOString(), db: db.backend, fetch: { keiba: keiba.getDiagnostics(), refresher: getStatus() } });

  // ---- auth ----
  if (p === '/api/register' && method === 'POST') {
    const { nickname, email, password, bio } = await readBody(req);
    if (!nickname || !email || !password) return sendJson(res, 400, { error: 'ニックネーム・メールアドレス・パスワードは必須です' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'メールアドレスの形式が正しくありません' });
    if (String(password).length < 8) return sendJson(res, 400, { error: 'パスワードは8文字以上にしてください' });
    if (await db.get('SELECT id FROM users WHERE email = ?', String(email).toLowerCase())) {
      return sendJson(res, 409, { error: 'このメールアドレスは既に登録されています' });
    }
    const info = await db.run('INSERT INTO users (nickname, email, password_hash, bio, balance, created_at) VALUES (?, ?, ?, ?, 100000, ?)',
      String(nickname).slice(0, 30), String(email).toLowerCase(), auth.hashPassword(String(password)), String(bio || '').slice(0, 200), new Date().toISOString());
    const user = await db.get('SELECT * FROM users WHERE id = ?', info.lastInsertRowid);
    const token = await auth.createSession(user.id);
    return sendJson(res, 201, { user: publicUser(user) }, { 'Set-Cookie': auth.sessionCookie(token) });
  }
  if (p === '/api/login' && method === 'POST') {
    const { email, password } = await readBody(req);
    const user = await db.get('SELECT * FROM users WHERE email = ?', String(email || '').toLowerCase());
    if (!user || !auth.verifyPassword(String(password || ''), user.password_hash)) {
      return sendJson(res, 401, { error: 'メールアドレスまたはパスワードが正しくありません' });
    }
    const token = await auth.createSession(user.id);
    return sendJson(res, 200, { user: publicUser(user) }, { 'Set-Cookie': auth.sessionCookie(token) });
  }
  if (p === '/api/logout' && method === 'POST') {
    await auth.destroySession(auth.parseCookies(req).session);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
  }
  if (p === '/api/me' && method === 'GET') {
    const user = await currentUser(req);
    return sendJson(res, 200, { user: publicUser(user) });
  }

  // ---- races (public read) ----
  if (p === '/api/races' && method === 'GET') {
    const date = url.searchParams.get('date') || jstDate(0);
    const rows = await db.all('SELECT * FROM races WHERE date = ? ORDER BY venue, race_no', date);
    return sendJson(res, 200, { date, races: rows.map(raceRow) });
  }
  const raceMatch = p.match(/^\/api\/races\/(\d{10,14})$/);
  if (raceMatch && method === 'GET') {
    const r = await db.get('SELECT * FROM races WHERE id = ?', raceMatch[1]);
    if (!r) return sendJson(res, 404, { error: 'レースが見つかりません' });
    const bets = await db.all('SELECT type, combos_json, total_stake FROM bets WHERE race_id = ?', r.id);
    const trend = {};
    for (const b of bets) for (const combo of JSON.parse(b.combos_json)) for (const n of combo) trend[n] = (trend[n] || 0) + 1;
    const commentRows = await db.all(
      `SELECT c.*, u.nickname FROM comments c JOIN users u ON u.id = c.user_id
       WHERE c.race_id = ? ORDER BY c.created_at DESC LIMIT 100`, r.id);
    const comments = commentRows.map((c) => ({ id: c.id, nickname: c.nickname, body: c.body, createdAt: c.created_at }));
    return sendJson(res, 200, { race: raceRow(r), entries: await entriesOf(r.id), trend, comments });
  }

  // Everything below requires login.
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'ログインが必要です' });

  if (p === '/api/refresh' && method === 'POST') {
    const result = await refreshOnce(false);
    return sendJson(res, 200, result);
  }

  // ---- betting ----
  if (p === '/api/bets' && method === 'POST') {
    const { raceId, type, combos, stakePerCombo, shareAsPost, comment } = await readBody(req);
    const spec = BET_TYPES[type];
    if (!spec) return sendJson(res, 400, { error: '券種が正しくありません' });
    const race = await db.get('SELECT * FROM races WHERE id = ?', String(raceId || ''));
    if (!race) return sendJson(res, 404, { error: 'レースが見つかりません' });
    if (race.status !== 'scheduled') return sendJson(res, 400, { error: 'このレースは既に発走しています' });
    if (race.post_time) {
      const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000);
      const todayStr = nowJst.toISOString().slice(0, 10);
      const nowHHMM = nowJst.toISOString().slice(11, 16);
      if (race.date < todayStr || (race.date === todayStr && race.post_time <= nowHHMM)) {
        return sendJson(res, 400, { error: '投票締切を過ぎています' });
      }
    }
    if (!Array.isArray(combos) || combos.length === 0 || combos.length > 100) {
      return sendJson(res, 400, { error: '買い目が正しくありません' });
    }
    const validNos = new Set((await entriesOf(race.id)).map((e) => e.horseNo));
    const normCombos = [];
    for (const combo of combos) {
      if (!Array.isArray(combo) || combo.length !== spec.size) return sendJson(res, 400, { error: '買い目の頭数が券種と合いません' });
      if (new Set(combo).size !== combo.length) return sendJson(res, 400, { error: '同じ馬を重複して選べません' });
      if (!combo.every((n) => validNos.has(Number(n)))) return sendJson(res, 400, { error: '出走馬にない馬番が含まれています' });
      normCombos.push(spec.ordered ? combo.map(Number) : combo.map(Number).sort((a, b) => a - b));
    }
    const stake = Number(stakePerCombo);
    if (!Number.isInteger(stake) || stake < 100 || stake % 100 !== 0) {
      return sendJson(res, 400, { error: '金額は1点100pt以上の100pt単位で指定してください' });
    }
    const total = stake * normCombos.length;
    const fresh = await db.get('SELECT * FROM users WHERE id = ?', user.id);
    if (fresh.balance < total) return sendJson(res, 400, { error: 'ポイント残高が不足しています' });
    await db.run('UPDATE users SET balance = balance - ? WHERE id = ?', total, user.id);
    const info = await db.run('INSERT INTO bets (user_id, race_id, type, combos_json, stake_per_combo, total_stake, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      user.id, race.id, type, JSON.stringify(normCombos), stake, total, new Date().toISOString());
    const betId = Number(info.lastInsertRowid);
    let postId = null;
    if (shareAsPost) {
      const label = normCombos.map((c) => c.join('-')).join(' / ');
      const body = `${race.venue} ${race.race_no}R ${race.name || ''}${label}（${stake}pt×${normCombos.length}点）${comment ? '\n' + String(comment).slice(0, 500) : ''}`;
      const pInfo = await db.run('INSERT INTO posts (user_id, race_id, bet_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
        user.id, race.id, betId, body, new Date().toISOString());
      postId = Number(pInfo.lastInsertRowid);
      await db.run('UPDATE bets SET post_id = ? WHERE id = ?', postId, betId);
    }
    const updated = await db.get('SELECT * FROM users WHERE id = ?', user.id);
    const bet = await db.get('SELECT * FROM bets WHERE id = ?', betId);
    return sendJson(res, 201, { bet: betRow(bet), balance: updated.balance });
  }
  if (p === '/api/my/bets' && method === 'GET') {
    const rows = await db.all('SELECT * FROM bets WHERE user_id = ? ORDER BY id DESC LIMIT 200', user.id);
    return sendJson(res, 200, { bets: rows.map(betRow) });
  }

  // ---- community ----
  if (p === '/api/feed' && method === 'GET') {
    const rows = await db.all(
      `SELECT p.*, u.nickname,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked
       FROM posts p JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 100`, user.id);
    const posts = rows.map((row) => ({
      id: row.id, userId: row.user_id, nickname: row.nickname, raceId: row.race_id, betId: row.bet_id,
      body: row.body, createdAt: row.created_at, likeCount: row.like_count, liked: !!row.liked,
    }));
    return sendJson(res, 200, { posts });
  }
  if (p === '/api/posts' && method === 'POST') {
    const { body, raceId } = await readBody(req);
    if (!body || !String(body).trim()) return sendJson(res, 400, { error: '本文を入力してください' });
    const info = await db.run('INSERT INTO posts (user_id, race_id, bet_id, body, created_at) VALUES (?, ?, NULL, ?, ?)',
      user.id, raceId || null, String(body).slice(0, 1000), new Date().toISOString());
    return sendJson(res, 201, { id: Number(info.lastInsertRowid) });
  }
  const likeMatch = p.match(/^\/api\/posts\/(\d+)\/like$/);
  if (likeMatch && method === 'POST') {
    const postId = Number(likeMatch[1]);
    const exists = await db.get('SELECT post_id FROM likes WHERE post_id = ? AND user_id = ?', postId, user.id);
    if (exists) await db.run('DELETE FROM likes WHERE post_id = ? AND user_id = ?', postId, user.id);
    else await db.run('INSERT INTO likes (post_id, user_id) VALUES (?, ?)', postId, user.id);
    const countRow = await db.get('SELECT COUNT(*) AS c FROM likes WHERE post_id = ?', postId);
    return sendJson(res, 200, { likeCount: countRow.c, liked: !exists });
  }
  const postCommentsMatch = p.match(/^\/api\/posts\/(\d+)\/comments$/);
  if (postCommentsMatch && method === 'GET') {
    const rows = await db.all(
      `SELECT c.*, u.nickname FROM comments c JOIN users u ON u.id = c.user_id
       WHERE c.post_id = ? ORDER BY c.created_at ASC LIMIT 200`, Number(postCommentsMatch[1]));
    const comments = rows.map((c) => ({ id: c.id, nickname: c.nickname, body: c.body, createdAt: c.created_at }));
    return sendJson(res, 200, { comments });
  }
  if (postCommentsMatch && method === 'POST') {
    const { body } = await readBody(req);
    if (!body || !String(body).trim()) return sendJson(res, 400, { error: 'コメントを入力してください' });
    await db.run('INSERT INTO comments (post_id, race_id, user_id, body, created_at) VALUES (?, NULL, ?, ?, ?)',
      Number(postCommentsMatch[1]), user.id, String(body).slice(0, 500), new Date().toISOString());
    return sendJson(res, 201, { ok: true });
  }
  const raceCommentsMatch = p.match(/^\/api\/races\/(\d{10,14})\/comments$/);
  if (raceCommentsMatch && method === 'POST') {
    const { body } = await readBody(req);
    if (!body || !String(body).trim()) return sendJson(res, 400, { error: 'コメントを入力してください' });
    await db.run('INSERT INTO comments (post_id, race_id, user_id, body, created_at) VALUES (NULL, ?, ?, ?, ?)',
      raceCommentsMatch[1], user.id, String(body).slice(0, 500), new Date().toISOString());
    return sendJson(res, 201, { ok: true });
  }
  // Copy-bet ("この予想に乗る") is just placing the same bet via POST /api/bets
  // with the original post's bet contents — the client reads them from the feed.

  if (p === '/api/posts/bet-source' && method === 'GET') {
    const postId = Number(url.searchParams.get('postId'));
    const post = await db.get('SELECT * FROM posts WHERE id = ?', postId);
    if (!post || !post.bet_id) return sendJson(res, 404, { error: '元の投票が見つかりません' });
    const bet = await db.get('SELECT * FROM bets WHERE id = ?', post.bet_id);
    return sendJson(res, 200, { bet: betRow(bet) });
  }

  // ---- rankings: only real registered users, no virtual members ----
  if (p === '/api/rankings' && method === 'GET') {
    const users = await db.all('SELECT * FROM users ORDER BY balance DESC');
    const stats = await db.all(
      `SELECT user_id, COUNT(*) AS n, SUM(total_stake) AS stake, SUM(payout) AS payout
       FROM bets WHERE status IN ('won', 'lost') GROUP BY user_id`);
    const statMap = new Map(stats.map((s) => [s.user_id, s]));
    const rankings = users.map((u) => {
      const s = statMap.get(u.id);
      const recovery = s && s.stake > 0 ? Math.round((s.payout / s.stake) * 1000) / 10 : null;
      return { id: u.id, nickname: u.nickname, balance: u.balance, settledBets: s ? s.n : 0, recoveryRate: recovery };
    });
    return sendJson(res, 200, { rankings });
  }

  return sendJson(res, 404, { error: 'not found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SITE_ORIGIN = 'https://keiba-virtual-public.onrender.com';
const ROBOTS_TXT = `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`;
function sitemapXml() {
  const today = new Date().toISOString().slice(0, 10);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE_ORIGIN}/</loc><lastmod>${today}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>\n</urlset>\n`;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(ROBOTS_TXT); }
    if (url.pathname === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' }); return res.end(sitemapXml()); }
    if (url.pathname === '/health' || url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(PUBLIC_DIR, path.normalize(rel));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // SPA fallback
      const index = path.join(PUBLIC_DIR, 'index.html');
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      return res.end(fs.readFileSync(index));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  } catch (e) {
    sendJson(res, 500, { error: String(e && e.message || e) });
  }
});

(async () => {
  try {
    await db.initDb();
  } catch (e) {
    console.error(`[db] データベースの初期化に失敗しました: ${e.message}`);
    console.error('[db] Tursoを使う場合は TURSO_DATABASE_URL / TURSO_AUTH_TOKEN を確認してください。未設定の場合はローカルSQLiteで起動します。');
    process.exit(1);
  }
  server.listen(PORT, () => {
    console.log(`keiba-virtual-public listening on port ${PORT}`);
    startRefresher();
  });
})();
