'use strict';
/**
 * Sports Navi (Yahoo!競馬, keiba.yahoo.co.jp) fetcher.
 *
 * Same source / URL-pattern approach as the Muse Space version:
 *   - Schedule index : https://keiba.yahoo.co.jp/schedule/list/{YYYY}/?month={M}
 *   - Meeting (1開催) : https://keiba.yahoo.co.jp/race/list/{meetingId}/
 *   - Race card (出馬表): https://keiba.yahoo.co.jp/race/denma/{raceId}/
 *   - Win/place odds  : https://keiba.yahoo.co.jp/odds/tfw/{raceId}/
 *   - Result/payouts  : https://keiba.yahoo.co.jp/race/result/{raceId}/
 * raceId is the 12-digit Yahoo race id (YYYY + 開催コード + 回 + 日 + R).
 *
 * HTML is parsed with tolerant regex/table-row extraction (no external
 * parser dependency). Every fetch goes through a small in-memory cache
 * (60s) so the 1-minute refresher does not hammer the source.
 *
 * NOTE (honesty): parsing is heuristic. If Yahoo changes markup, a race
 * may come back with partial fields; missing payouts simply leave bets
 * unsettled instead of settling them on guessed numbers.
 */
const BASE = 'https://keiba.yahoo.co.jp';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const cache = new Map(); // url -> { at, text }
const CACHE_TTL_MS = 60 * 1000;

async function fetchText(url, ttlMs = CACHE_TTL_MS) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.text;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ja' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const text = await res.text();
    cache.set(url, { at: Date.now(), text });
    return text;
  } finally {
    clearTimeout(timer);
  }
}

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

function extractHrefs(html) {
  const out = [];
  const re = /href="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

/** Discover meeting ids (race/list/XXXXXXXXXX) scheduled on a given date. */
async function discoverMeetingIds(dateStr) {
  const [y, mo] = dateStr.split('-');
  const html = await fetchText(`${BASE}/schedule/list/${y}/?month=${Number(mo)}`, 30 * 60 * 1000);
  const ids = new Set();
  for (const href of extractHrefs(html)) {
    const m = href.match(/\/race\/list\/(\d{10})\//);
    if (m) ids.add(m[1]);
  }
  return [...ids];
}

/** List race ids belonging to a meeting page. */
async function discoverRaceIds(meetingId) {
  const html = await fetchText(`${BASE}/race/list/${meetingId}/`);
  const ids = new Set();
  for (const href of extractHrefs(html)) {
    const m = href.match(/\/race\/(?:denma|result)\/(\d{12})\//) || href.match(/\/odds\/tfw\/(\d{12})\//);
    if (m) ids.add(m[1]);
  }
  return [...ids].sort();
}

const VENUE_BY_CODE = {
  '01': '札幌', '02': '函館', '03': '福島', '04': '新潟', '05': '東京', '06': '中山',
  '07': '中京', '08': '京都', '09': '阪神', '10': '小倉',
  '30': '門別', '35': '盛岡', '36': '水沢', '42': '浦和', '43': '船橋', '44': '大井',
  '45': '川崎', '46': '金沢', '47': '笠松', '48': '名古屋', '50': '園田', '51': '姫路',
  '54': '高知', '55': '佐賀', '65': '帯広',
};

function raceMetaFromId(raceId, meetingDate) {
  const venueCode = raceId.slice(4, 6);
  const raceNo = Number(raceId.slice(10, 12));
  return { venue: VENUE_BY_CODE[venueCode] || '', raceNo, date: meetingDate || '' };
}

/** Parse a table into rows of cell texts. */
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

/** Fetch and parse the race card (出馬表) for one race. */
async function fetchRaceCard(raceId) {
  const html = await fetchText(`${BASE}/race/denma/${raceId}/`);
  const title = stripTags((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
  const text = stripTags(html);
  const postMatch = text.match(/(\d{1,2}):(\d{2})\s*発走/) || text.match(/発走\s*(\d{1,2}):(\d{2})/);
  const distMatch = text.match(/(芝|ダート|障害)[^0-9]{0,4}(\d{3,4})m/);
  const entries = [];
  for (const cells of parseRows(html)) {
    // Heuristic: a denma row contains frame, horse number, horse name, jockey.
    const nums = cells.map((c) => (/^\d{1,2}$/.test(c) ? Number(c) : null));
    const horseNoIdx = nums.findIndex((n, i) => n !== null && i > 0 && n >= 1 && n <= 18);
    if (horseNoIdx === -1) continue;
    const horseNo = nums[horseNoIdx];
    const name = cells[horseNoIdx + 1] || '';
    if (!name || name.length > 30 || /馬名|騎手/.test(name)) continue;
    if (entries.some((e) => e.horseNo === horseNo)) continue;
    entries.push({
      horseNo,
      frame: nums[0] || 0,
      horseName: name,
      jockey: cells[horseNoIdx + 3] || cells[horseNoIdx + 2] || '',
      winOdds: 0, placeOdds: 0, popularity: 0,
    });
  }
  entries.sort((a, b) => a.horseNo - b.horseNo);
  return {
    raceId,
    name: title.replace(/\s*\|.*$/, '').replace(/出馬表.*$/, '').trim(),
    postTime: postMatch ? `${String(postMatch[1]).padStart(2, '0')}:${postMatch[2]}` : '',
    surface: distMatch ? distMatch[1] : '',
    distance: distMatch ? `${distMatch[2]}m` : '',
    entries,
  };
}

/** Fetch win/place odds (単勝・複勝) for one race. Returns Map horseNo -> {win, place, popularity}. */
async function fetchWinOdds(raceId) {
  const html = await fetchText(`${BASE}/odds/tfw/${raceId}/`);
  const odds = new Map();
  for (const cells of parseRows(html)) {
    const noIdx = cells.findIndex((c) => /^\d{1,2}$/.test(c));
    if (noIdx === -1) continue;
    const horseNo = Number(cells[noIdx]);
    const numsAfter = cells.slice(noIdx + 1).map((c) => {
      const m = c.match(/(\d+\.\d+)/);
      return m ? Number(m[1]) : null;
    }).filter((v) => v !== null);
    if (!numsAfter.length) continue;
    // tfw table columns are roughly: 馬番, 馬名, 単勝オッズ, 複勝オッズ(下限-上限), 人気
    const popCell = cells.find((c) => /^\d{1,2}$/.test(c) && c !== cells[noIdx]);
    odds.set(horseNo, {
      win: numsAfter[0] || 0,
      place: numsAfter[1] || 0,
      popularity: popCell ? Number(popCell) : 0,
    });
  }
  return odds;
}

function comboKey(nums, ordered) {
  const arr = ordered ? [...nums] : [...nums].sort((a, b) => a - b);
  return arr.join('-');
}

/**
 * Fetch result + payouts. Returns { finish: [horseNo...], payouts: {...} }
 * payouts are per-100-points amounts keyed like:
 *   win: {"5": 420}, place: {"5": 150}, quinella: {"5-9": 1040},
 *   wide: {"5-9": 340}, trio: {"5-9-11": 3210}, trifecta: {"5-9-11": 18240}
 */
async function fetchResult(raceId) {
  const html = await fetchText(`${BASE}/race/result/${raceId}/`, 30 * 1000);
  const rows = parseRows(html);
  const finish = [];
  for (const cells of rows) {
    if (/^\d{1,2}$/.test(cells[0] || '')) {
      const noCell = cells.find((c, i) => i >= 2 && /^\d{1,2}$/.test(c));
      if (noCell && finish.length < 3) finish.push(Number(noCell));
    }
    if (finish.length >= 3) break;
  }
  const payouts = { win: {}, place: {}, quinella: {}, wide: {}, trio: {}, trifecta: {} };
  const text = stripTags(html);
  const grab = (label, target, ordered, size) => {
    const idx = text.indexOf(label);
    if (idx === -1) return;
    const seg = text.slice(idx, idx + 500);
    const re = new RegExp(`([\\d]+(?:[-=][\\d]+){${size - 1}})\\s*([\\d,]{2,})\\s*円`);
    let m;
    const global = new RegExp(re.source, 'g');
    let count = 0;
    while ((m = global.exec(seg)) && count < 4) {
      const nums = m[1].split(/[-=]/).map(Number);
      payouts[target][comboKey(nums, ordered)] = Number(m[2].replace(/,/g, ''));
      count++;
    }
  };
  grab('単勝', 'win', true, 1);
  grab('複勝', 'place', true, 1);
  grab('馬連', 'quinella', false, 2);
  grab('ワイド', 'wide', false, 2);
  grab('3連複', 'trio', false, 3);
  grab('三連単', 'trifecta', true, 3);
  grab('3連単', 'trifecta', true, 3);
  const hasPayout = Object.values(payouts).some((t) => Object.keys(t).length);
  return { finish, payouts: hasPayout ? payouts : null };
}

module.exports = {
  BASE, discoverMeetingIds, discoverRaceIds, raceMetaFromId,
  fetchRaceCard, fetchWinOdds, fetchResult, comboKey,
};
