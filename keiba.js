'use strict';
/**
 * Sports Navi (スポーツナビ, sports.yahoo.co.jp) fetcher.
 *
 * The old Yahoo!競馬 domain (keiba.yahoo.co.jp) no longer resolves; the
 * service moved to sports.yahoo.co.jp and every URL pattern changed.
 * Patterns below were verified against the live site on 2026-12-10:
 *
 * JRA (中央競馬, base https://sports.yahoo.co.jp/keiba):
 *   - Monthly schedule : /schedule/monthly/?year={YYYY}&month={M}
 *   - Meeting (1開催)   : /race/list/{meetingId}/   meetingId = 8 digits
 *                        (YY + venueCode2 + kai2 + day2, e.g. 26060501)
 *   - Race id          : 10 digits = meetingId + raceNo2 (e.g. 2606050211)
 *   - Race card (出馬表): /race/denma/{raceId}
 *   - Win/place odds   : /race/odds/tfw/{raceId}
 *   - Result/payouts   : /race/result/{raceId}
 *   The meeting date is NOT in the JRA meeting id; it is read from the
 *   meeting page itself (its title carries e.g. 2026年12月12日).
 *
 * NAR (地方競馬, base https://sports.yahoo.co.jp/keiba_local):
 *   - Monthly schedule : /schedule/monthly/?year={YYYY}&month={M}
 *   - Meeting          : /race/list/{meetingId}    meetingId = 10 digits
 *                        (YYYYMMDD + venueCode2, e.g. 2026121019 = 船橋)
 *   - Race id          : 14 digits = YYYYMMDD + venueCode2 + day2 + raceNo2
 *                        (e.g. 20261210190401)
 *   - Card / odds / result: /race/denma/{raceId}, /race/odds/tfw/{raceId},
 *                        /race/result/{raceId}
 *
 * Parsing is regex/table-row based (no external parser). Every fetch is
 * recorded in an in-memory diagnostics log (see getDiagnostics, surfaced
 * via /health) so failures are visible instead of silently swallowed.
 * Missing payouts never settle bets on guessed numbers.
 */
const JRA_BASE = 'https://sports.yahoo.co.jp/keiba';
const NAR_BASE = 'https://sports.yahoo.co.jp/keiba_local';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const cache = new Map(); // url -> { at, text }
const CACHE_TTL_MS = 60 * 1000;

// ---------- diagnostics ----------
const diag = {
  startedAt: new Date().toISOString(),
  fetchOk: 0,
  fetchFail: 0,
  lastOkAt: null,
  lastFailAt: null,
  lastFailStep: null,
  lastFailMessage: null,
  events: [], // newest last, capped
};
function noteEvent(ok, step, url, info) {
  const ev = { at: new Date().toISOString(), ok, step, url, info: info || '' };
  diag.events.push(ev);
  if (diag.events.length > 40) diag.events.splice(0, diag.events.length - 40);
  if (ok) { diag.fetchOk++; diag.lastOkAt = ev.at; }
  else {
    diag.fetchFail++;
    diag.lastFailAt = ev.at;
    diag.lastFailStep = step;
    diag.lastFailMessage = String(info || '');
    console.error(`[keiba] fetch failed step=${step} url=${url} err=${info}`);
  }
}
function getDiagnostics() {
  return {
    startedAt: diag.startedAt,
    fetchOk: diag.fetchOk,
    fetchFail: diag.fetchFail,
    lastOkAt: diag.lastOkAt,
    lastFailAt: diag.lastFailAt,
    lastFailStep: diag.lastFailStep,
    lastFailMessage: diag.lastFailMessage,
    recentEvents: diag.events.slice(-10),
  };
}

// ---------- http ----------
async function fetchText(url, ttlMs = CACHE_TTL_MS, step = 'fetch') {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.text;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ja' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    cache.set(url, { at: Date.now(), text });
    noteEvent(true, step, url, `${text.length} bytes`);
    return text;
  } catch (e) {
    noteEvent(false, step, url, e && e.message ? e.message : String(e));
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- html helpers ----------
function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractAnchors(html) {
  const out = [];
  const re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) out.push({ href: m[1], text: stripTags(m[2]) });
  return out;
}

function parseRows(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(html))) {
    const cells = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let td;
    while ((td = tdRe.exec(tr[1]))) cells.push(stripTags(td[1]));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function pageTitle(html) {
  return stripTags((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
}

/** First YYYY年M月D日 found in the page text, as YYYY-MM-DD (or ''). */
function parseDateInText(text) {
  const m = String(text || '').match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (!m) return '';
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

const JRA_VENUE_BY_CODE = {
  '01': '札幌', '02': '函館', '03': '福島', '04': '新潟', '05': '東京',
  '06': '中山', '07': '中京', '08': '京都', '09': '阪神', '10': '小倉',
};
const NAR_VENUE_NAMES = ['門別', '盛岡', '水沢', '浦和', '船橋', '大井', '川崎', '金沢', '笠松', '名古屋', '園田', '姫路', '高知', '佐賀', '帯広'];

function baseFor(source) { return source === 'nar' ? NAR_BASE : JRA_BASE; }
function sourceForRaceId(raceId) { return String(raceId).length >= 14 ? 'nar' : 'jra'; }

// ---------- discovery ----------
/**
 * Discover meetings held on dateStr (YYYY-MM-DD) from both JRA and NAR
 * monthly schedule pages. Returns [{ source, meetingId, date, venue }].
 * JRA meeting ids carry no date, so each JRA meeting page is fetched and
 * its own date is read from the page; NAR meeting ids embed the date.
 */
async function discoverMeetings(dateStr) {
  const [y, mo] = dateStr.split('-');
  const month = Number(mo);
  const meetings = [];
  const seen = new Set();

  // --- JRA ---
  try {
    const html = await fetchText(`${JRA_BASE}/schedule/monthly/?year=${y}&month=${month}`, 30 * 60 * 1000, 'jra-schedule');
    const ids = new Set();
    for (const a of extractAnchors(html)) {
      const m = a.href.match(/\/race\/list\/(\d{8})(?:[/?#]|$)/);
      if (m) ids.add(m[1]);
    }
    for (const meetingId of ids) {
      if (seen.has(meetingId)) continue;
      seen.add(meetingId);
      try {
        const page = await fetchText(`${JRA_BASE}/race/list/${meetingId}`, 10 * 60 * 1000, 'jra-meeting');
        const title = pageTitle(page);
        const date = parseDateInText(title) || parseDateInText(stripTags(page).slice(0, 2000));
        if (date !== dateStr) continue;
        const venueMatch = title.match(/(\S+?)競馬場/);
        meetings.push({
          source: 'jra', meetingId, date: dateStr,
          venue: venueMatch ? venueMatch[1] : (JRA_VENUE_BY_CODE[meetingId.slice(2, 4)] || ''),
        });
      } catch { /* one bad meeting page must not stop discovery */ }
    }
  } catch { /* schedule fetch failure already recorded in diagnostics */ }

  // --- NAR ---
  try {
    const html = await fetchText(`${NAR_BASE}/schedule/monthly/?year=${y}&month=${month}`, 30 * 60 * 1000, 'nar-schedule');
    const compact = dateStr.replace(/-/g, '');
    for (const a of extractAnchors(html)) {
      const m = a.href.match(/\/race\/list\/(\d{10})(?:[/?#]|$)/);
      if (!m) continue;
      const meetingId = m[1];
      if (!meetingId.startsWith(compact) || seen.has(meetingId)) continue;
      seen.add(meetingId);
      const venue = a.text.replace(/[☆★\s]/g, '');
      meetings.push({
        source: 'nar', meetingId, date: dateStr,
        venue: NAR_VENUE_NAMES.includes(venue) ? venue : '',
      });
    }
    // Fill any missing NAR venue names from the meeting pages themselves.
    for (const mt of meetings) {
      if (mt.source !== 'nar' || mt.venue) continue;
      try {
        const page = await fetchText(`${NAR_BASE}/race/list/${mt.meetingId}`, 10 * 60 * 1000, 'nar-meeting');
        const text = stripTags(page).slice(0, 3000);
        mt.venue = NAR_VENUE_NAMES.find((v) => text.includes(v)) || '';
      } catch { /* leave blank; cards still import */ }
    }
  } catch { /* recorded in diagnostics */ }

  return meetings;
}

/** List race ids belonging to a meeting (from its race-list page). */
async function discoverRaceIds(meeting) {
  const base = baseFor(meeting.source);
  const html = await fetchText(`${base}/race/list/${meeting.meetingId}`, CACHE_TTL_MS, 'race-list');
  const ids = new Set();
  for (const a of extractAnchors(html)) {
    const m = a.href.match(/\/race\/(?:index|denma|result)\/(\d{10,14})(?:[/?#]|$)/)
      || a.href.match(/\/race\/odds\/tfw\/(\d{10,14})(?:[/?#]|$)/);
    if (m && m[1].startsWith(meeting.meetingId)) ids.add(m[1]);
  }
  return [...ids].sort();
}

function raceMetaFromId(raceId) {
  const id = String(raceId);
  if (id.length >= 14) {
    return { venue: '', raceNo: Number(id.slice(12, 14)), date: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}` };
  }
  return { venue: JRA_VENUE_BY_CODE[id.slice(2, 4)] || '', raceNo: Number(id.slice(8, 10)), date: '' };
}

// ---------- race card ----------
async function fetchRaceCard(raceId) {
  const source = sourceForRaceId(raceId);
  const html = await fetchText(`${baseFor(source)}/race/denma/${raceId}`, CACHE_TTL_MS, 'denma');
  const title = pageTitle(html);
  const text = stripTags(html);
  const postMatch = text.match(/(\d{1,2}):(\d{2})\s*発走/) || text.match(/発走\s*(\d{1,2}):(\d{2})/);
  const distMatch = text.match(/(芝|ダート|障害)[^0-9]{0,4}(\d{3,4})m/);
  let name = title
    .replace(/^.*?競馬\s*-\s*/, '')
    .replace(/^\d{4}年/, '')
    .replace(/\s*出馬表.*$/, '')
    .replace(/\s*\|.*$/, '')
    .trim();
  const entries = [];
  for (const cells of parseRows(html)) {
    // Denma row layout: 枠番 / 馬番 / 馬名 性齢・毛色 / 騎手 斤量 / 調教師 / ...
    const horseNoIdx = cells.findIndex((c, i) => i > 0 && /^\d{1,2}$/.test(c) && Number(c) >= 1 && Number(c) <= 18);
    if (horseNoIdx === -1) continue;
    const horseNo = Number(cells[horseNoIdx]);
    const nameCell = cells[horseNoIdx + 1] || '';
    const horseName = nameCell.split(/\s+/)[0] || '';
    if (!horseName || horseName.length > 30 || /馬名|騎手/.test(horseName)) continue;
    if (entries.some((e) => e.horseNo === horseNo)) continue;
    const jockeyCell = cells[horseNoIdx + 2] || '';
    entries.push({
      horseNo,
      frame: /^\d{1,2}$/.test(cells[0] || '') ? Number(cells[0]) : 0,
      horseName,
      jockey: jockeyCell.split(/\s+/)[0] || '',
      winOdds: 0, placeOdds: 0, popularity: 0,
    });
  }
  entries.sort((a, b) => a.horseNo - b.horseNo);
  if (!entries.length) noteEvent(true, 'denma-empty', `${baseFor(source)}/race/denma/${raceId}`, '0 entries parsed');
  return {
    raceId,
    name,
    postTime: postMatch ? `${String(postMatch[1]).padStart(2, '0')}:${postMatch[2]}` : '',
    surface: distMatch ? distMatch[1] : '',
    distance: distMatch ? `${distMatch[2]}m` : '',
    entries,
  };
}

// ---------- odds ----------
async function fetchWinOdds(raceId) {
  const source = sourceForRaceId(raceId);
  const html = await fetchText(`${baseFor(source)}/race/odds/tfw/${raceId}`, CACHE_TTL_MS, 'odds');
  const odds = new Map();
  if (/データを取得できませんでした/.test(html)) return odds;
  // The tfw page holds many tables (馬連/3連単 matrices etc.). Only the
  // first table — header 枠番/馬番/馬名/単勝/複勝 — carries win/place odds:
  // rows are [frame, horseNo, name, winOdds, "placeLow - placeHigh"].
  const rows = parseRows(html);
  const headIdx = rows.findIndex((c) => c.includes('馬名') && c.includes('単勝'));
  if (headIdx === -1) return odds;
  for (let i = headIdx + 1; i < rows.length; i++) {
    const cells = rows[i];
    if (cells.length < 5) break;
    if (!/^\d{1,2}$/.test(cells[0]) || !/^\d{1,2}$/.test(cells[1])) break;
    const win = Number(cells[3]);
    if (!Number.isFinite(win) || win <= 0) break;
    const placeMatch = String(cells[4]).match(/(\d+\.\d+)/);
    odds.set(Number(cells[1]), {
      win,
      place: placeMatch ? Number(placeMatch[1]) : 0,
      popularity: 0,
    });
  }
  // Popularity is not printed in this table; derive it from win odds
  // (shortest odds = 1番人気), which is how the market ranks them.
  const ranked = [...odds.entries()].sort((a, b) => a[1].win - b[1].win);
  ranked.forEach(([, o], idx) => { o.popularity = idx + 1; });
  return odds;
}

// ---------- results / payouts ----------
function comboKey(nums, ordered) {
  const arr = ordered ? [...nums] : [...nums].sort((a, b) => a - b);
  return arr.join('-');
}

async function fetchResult(raceId) {
  const source = sourceForRaceId(raceId);
  const html = await fetchText(`${baseFor(source)}/race/result/${raceId}`, 30 * 1000, 'result');
  const rows = parseRows(html);

  // Finish order: the table whose header row starts with 着順
  // (columns: 着順 / 枠番 / 馬番 / 馬名 ...). Read ranks 1..3.
  const finish = [];
  const headIdx = rows.findIndex((c) => c[0] === '着順' && c.includes('馬番'));
  if (headIdx !== -1) {
    const byRank = [];
    for (let i = headIdx + 1; i < rows.length; i++) {
      const cells = rows[i];
      if (!/^\d{1,2}$/.test(cells[0] || '') || !/^\d{1,2}$/.test(cells[2] || '')) break;
      byRank.push({ rank: Number(cells[0]), horseNo: Number(cells[2]) });
      if (byRank.length >= 3) break;
    }
    byRank.sort((a, b) => a.rank - b.rank);
    for (const r of byRank.slice(0, 3)) finish.push(r.horseNo);
  }

  // Payouts: rows of the 払戻金 tables. A row either starts with a bet-type
  // label (単勝/複勝/...) or is a continuation row whose first cell is the
  // combination. JRA labels quinella 馬連, NAR labels it 馬複; ordered
  // combos use '→' on NAR pages and '-' on JRA pages.
  const LABEL_MAP = {
    '単勝': { target: 'win', size: 1, ordered: true },
    '複勝': { target: 'place', size: 1, ordered: true },
    '馬連': { target: 'quinella', size: 2, ordered: false },
    '馬複': { target: 'quinella', size: 2, ordered: false },
    'ワイド': { target: 'wide', size: 2, ordered: false },
    '3連複': { target: 'trio', size: 3, ordered: false },
    '3連単': { target: 'trifecta', size: 3, ordered: true },
  };
  const payouts = { win: {}, place: {}, quinella: {}, wide: {}, trio: {}, trifecta: {} };
  const payStart = html.indexOf('払戻金');
  const payRows = payStart === -1 ? [] : parseRows(html.slice(payStart));
  let current = null;
  for (const cells of payRows) {
    if (cells[0] === '着順') { current = null; continue; }
    let comboStr = null;
    let amountStr = null;
    if (LABEL_MAP[cells[0]]) {
      current = LABEL_MAP[cells[0]];
      comboStr = cells[1];
      amountStr = cells[2];
    } else if (current && /^\d+(?:[-→]\d+)*$/.test(cells[0] || '') && /円/.test(cells[1] || '')) {
      comboStr = cells[0];
      amountStr = cells[1];
    }
    if (!current || !comboStr || !amountStr) continue;
    const nums = comboStr.split(/[-→]/).map(Number);
    if (nums.length !== current.size || nums.some((n) => !Number.isFinite(n))) continue;
    const amount = Number(String(amountStr).replace(/[,円]/g, ''));
    if (!Number.isFinite(amount)) continue;
    payouts[current.target][comboKey(nums, current.ordered)] = amount;
  }
  const hasPayout = Object.values(payouts).some((t) => Object.keys(t).length);
  return { finish, payouts: hasPayout ? payouts : null };
}

module.exports = {
  discoverMeetings, discoverRaceIds, raceMetaFromId,
  fetchRaceCard, fetchWinOdds, fetchResult, comboKey, getDiagnostics,
  // exported for local tests
  _parseDateInText: parseDateInText, _extractAnchors: extractAnchors,
};
