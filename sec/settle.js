'use strict';
/** Bet settlement from actual payouts (per-100-points amounts). */
const db = require('./db');
const { comboKey } = require('./keiba');

const TYPE_TO_PAYOUT_KEY = {
  win: 'win', place: 'place', quinella: 'quinella',
  wide: 'wide', trio: 'trio', trifecta: 'trifecta',
};
const ORDERED = { trifecta: true };

function comboHits(type, combo, finish) {
  if (!finish || finish.length < 3) return false;
  const [f1, f2, f3] = finish;
  const s = [...combo].sort((a, b) => a - b);
  switch (type) {
    case 'win': return combo[0] === f1;
    case 'place': {
      // Caller adjusts for small fields via payouts presence; top-3 default.
      return [f1, f2, f3].includes(combo[0]);
    }
    case 'quinella': return comboKey(s) === comboKey([f1, f2]);
    case 'wide': {
      const pairs = [comboKey([f1, f2]), comboKey([f1, f3]), comboKey([f2, f3])];
      return pairs.includes(comboKey(s));
    }
    case 'trio': return comboKey(s) === comboKey([f1, f2, f3]);
    case 'trifecta': return combo[0] === f1 && combo[1] === f2 && combo[2] === f3;
    default: return false;
  }
}

/**
 * Settle all pending bets for a finished race.
 * Payouts are per 100 points: payout = stakePerCombo / 100 * payoutAmount.
 * If the payout table for a bet type is missing, the bet stays pending
 * (never settled on guessed numbers).
 */
async function settleRace(race) {
  if (!race.finish_json || !race.payouts_json) return { settled: 0, skipped: 0 };
  const finish = JSON.parse(race.finish_json);
  const payouts = JSON.parse(race.payouts_json);
  const bets = await db.all("SELECT * FROM bets WHERE race_id = ? AND status = 'pending'", race.id);
  let settled = 0, skipped = 0;
  for (const bet of bets) {
    const table = payouts[TYPE_TO_PAYOUT_KEY[bet.type]] || {};
    const combos = JSON.parse(bet.combos_json);
    let payout = 0;
    let resolvable = true;
    for (const combo of combos) {
      if (!comboHits(bet.type, combo, finish)) continue;
      const key = comboKey(combo, !!ORDERED[bet.type]);
      const amount = table[key];
      if (amount == null) { resolvable = false; break; }
      payout += Math.floor((bet.stake_per_combo / 100) * amount);
    }
    // Non-hitting bets are resolvable only if we have the payout table at all,
    // otherwise we cannot distinguish "lost" from "data not yet published".
    if (!resolvable || (payout === 0 && Object.keys(table).length === 0)) { skipped++; continue; }
    const status = payout > 0 ? 'won' : 'lost';
    await db.run('UPDATE bets SET status = ?, payout = ? WHERE id = ?', status, payout, bet.id);
    if (payout > 0) await db.run('UPDATE users SET balance = balance + ? WHERE id = ?', payout, bet.user_id);
    settled++;
  }
  return { settled, skipped };
}

module.exports = { settleRace, comboHits };
