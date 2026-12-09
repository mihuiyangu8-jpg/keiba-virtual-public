'use strict';
/**
 * Background refresher:
 *  - every 1 minute: today's odds refresh, results for started races,
 *    and auto-settlement (lightweight pass)
 *  - full discovery (today + tomorrow race cards) at startup and then
 *    roughly every 30 minutes inside the same loop, which also covers
 *    the "each morning" full fetch when the process keeps running.
 * An overlap guard prevents concurrent passes.
 */
const db = require('./db');
const keiba = require('./keiba');
const { settleRace } = require('./settle');

let running = false;
let lastFullAt = 0;
const FULL_INTERVAL_MS = 30 * 60 * 1000;

const status = {
  lastRunAt: null,
  lastRunError: null,
  lastFullAt: null,
  lastFull: null, // { date, meetings, races, entries } of the most recent full fetch
};
function getStatus() { return { ...status }; }

function jstDate(offsetDays = 0) {
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function upsertRace(r) {
  return db.run(`
    INSERT INTO races (id, date, venue, race_no, name, post_time, distance, surface, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?)
    ON CONFLICT(id) DO UPDATE SET
      name = CASE WHEN excluded.name != '' THEN excluded.name ELSE races.name END,
      post_time = CASE WHEN excluded.post_time != '' THEN excluded.post_time ELSE races.post_time END,
      distance = CASE WHEN excluded.distance != '' THEN excluded.distance ELSE races.distance END,
      surface = CASE WHEN excluded.surface != '' THEN excluded.surface ELSE races.surface END,
      updated_at = excluded.updated_at
  `, r.id, r.date, r.venue, r.race_no, r.name, r.post_time, r.distance, r.surface, r.updated_at);
}

function upsertEntry(e) {
  return db.run(`
    INSERT INTO entries (race_id, horse_no, frame, horse_name, jockey, win_odds, place_odds, popularity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(race_id, horse_no) DO UPDATE SET
      horse_name = CASE WHEN excluded.horse_name != '' THEN excluded.horse_name ELSE entries.horse_name END,
      jockey = CASE WHEN excluded.jockey != '' THEN excluded.jockey ELSE entries.jockey END,
      win_odds = CASE WHEN excluded.win_odds > 0 THEN excluded.win_odds ELSE entries.win_odds END,
      place_odds = CASE WHEN excluded.place_odds > 0 THEN excluded.place_odds ELSE entries.place_odds END,
      popularity = CASE WHEN excluded.popularity > 0 THEN excluded.popularity ELSE entries.popularity END
  `, e.race_id, e.horse_no, e.frame, e.horse_name, e.jockey, e.win_odds, e.place_odds, e.popularity);
}

async function fullFetch(dateStr) {
  let raceCount = 0;
  let entryCount = 0;
  const meetings = await keiba.discoverMeetings(dateStr);
  for (const meeting of meetings) {
    let raceIds = [];
    try { raceIds = await keiba.discoverRaceIds(meeting); } catch { continue; }
    for (const raceId of raceIds) {
      try {
        const card = await keiba.fetchRaceCard(raceId);
        const meta = keiba.raceMetaFromId(raceId);
        await upsertRace({
          id: raceId, date: dateStr, venue: meeting.venue || meta.venue, race_no: meta.raceNo,
          name: card.name || '', post_time: card.postTime || '',
          distance: card.distance || '', surface: card.surface || '',
          updated_at: new Date().toISOString(),
        });
        for (const e of card.entries) {
          await upsertEntry({
            race_id: raceId, horse_no: e.horseNo, frame: e.frame || 0,
            horse_name: e.horseName || '', jockey: e.jockey || '',
            win_odds: 0, place_odds: 0, popularity: 0,
          });
          entryCount++;
        }
        raceCount++;
      } catch { /* one bad race page must not stop the whole pass */ }
    }
  }
  status.lastFull = { date: dateStr, meetings: meetings.length, races: raceCount, entries: entryCount };
  console.log(`[refresher] full fetch ${dateStr}: meetings=${meetings.length} races=${raceCount} entries=${entryCount}`);
  return raceCount;
}

async function refreshOddsAndResults(dateStr) {
  const races = await db.all("SELECT * FROM races WHERE date = ? AND status = 'scheduled'", dateStr);
  const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const nowHHMM = nowJst.toISOString().slice(11, 16);
  for (const race of races) {
    try {
      const odds = await keiba.fetchWinOdds(race.id);
      for (const [horseNo, o] of odds) {
        await upsertEntry({
          race_id: race.id, horse_no: horseNo, frame: 0, horse_name: '', jockey: '',
          win_odds: o.win || 0, place_odds: o.place || 0, popularity: o.popularity || 0,
        });
      }
    } catch { /* odds not published yet / page error: keep old values */ }
    if (race.post_time && race.post_time <= nowHHMM) {
      try {
        const result = await keiba.fetchResult(race.id);
        if (result.finish.length >= 3 && result.payouts) {
          await db.run("UPDATE races SET status = 'finished', finish_json = ?, payouts_json = ?, updated_at = ? WHERE id = ?",
            JSON.stringify(result.finish), JSON.stringify(result.payouts), new Date().toISOString(), race.id);
          await settleRace({ ...race, finish_json: JSON.stringify(result.finish), payouts_json: JSON.stringify(result.payouts) });
        }
      } catch { /* result not published yet: retry next minute */ }
    }
  }
}

async function refreshOnce(forceFull = false) {
  if (running) return { skipped: true };
  running = true;
  status.lastRunAt = new Date().toISOString();
  try {
    const today = jstDate(0);
    const tomorrow = jstDate(1);
    if (forceFull || Date.now() - lastFullAt > FULL_INTERVAL_MS) {
      await fullFetch(today).catch((e) => { console.error('[refresher] full fetch (today) failed:', e && e.message || e); return 0; });
      await fullFetch(tomorrow).catch((e) => { console.error('[refresher] full fetch (tomorrow) failed:', e && e.message || e); return 0; });
      lastFullAt = Date.now();
      status.lastFullAt = new Date().toISOString();
    }
    await refreshOddsAndResults(today);
    // Settle anything that became finished earlier and still has pendings.
    const finished = await db.all("SELECT * FROM races WHERE status = 'finished'");
    for (const race of finished) await settleRace(race);
    status.lastRunError = null;
    return { ok: true };
  } catch (e) {
    status.lastRunError = String(e && e.message || e);
    return { ok: false, error: status.lastRunError };
  } finally {
    running = false;
  }
}

function startRefresher() {
  refreshOnce(true).catch(() => {});
  const timer = setInterval(() => { refreshOnce(false).catch(() => {}); }, 60 * 1000);
  timer.unref();
  return timer;
}

module.exports = { startRefresher, refreshOnce, jstDate, getStatus };
