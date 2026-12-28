// server/tableRecovery.js
// Checks a restored real-money table against the escrow before anybody plays on
// it, and keeps track of cashouts that were promised but may not have been paid.
//
// The saved file can be older than the chain: a volume restored from a backup, or
// a rollback to a build that did not write it. Playing on from such a file would
// let the operator sign for chips that already left the escrow. The chain is
// asked first, and a table that disagrees with it is not restored.

import { isInHand, voidHand } from "./tableStore.js";

const STATUS_CLOSED = 2; // PokerEscrow.TableStatus

/**
 * @returns { ok:false, reason }                       out of date, do not use it
 *        | { ok:true, voided, removed, credited }     safe to play on
 * Throws when the chain cannot be read. The caller keeps the table on hold and retries.
 */
export async function checkAgainstChain(t, escrow) {
  const id = BigInt(t.id);
  const info   = await escrow.getTableInfo(id);
  const status = Number(info[5]);
  if (BigInt(info[0]) === 0n)   return { ok: false, reason: 'the escrow has no such table' };
  if (status === STATUS_CLOSED) return { ok: false, reason: 'the escrow has closed this table' };

  // The chain's hand number only moves when a hand is settled, and the server
  // moves on after signing. So the chain can be behind the save, or one ahead of
  // a finished hand. Further ahead means hands were settled that the save missed.
  const newest = t.handNonce + (t.phase === 'showdown' ? 1 : 0);
  if (Number(info[7]) > newest) return { ok: false, reason: 'the escrow has settled later hands than the save knows' };

  const seated   = t.players.filter(p => !p.isBot && !p.leaving);
  const deposits = await Promise.all(seated.map(p => escrow.getPlayerDeposit(id, p.addr)));
  const gone = [], credited = [];
  for (const [i, p] of seated.entries()) {
    const deposit = Number(deposits[i]);
    // Nothing of theirs is left in the escrow: refunded before the game began, or
    // already cashed out. It would refuse any further cashout for this seat, so
    // the chips in front of them are worth nothing and must not be played with.
    if (deposit === 0) { gone.push(p); continue; }
    // A deposit only ever grows (a rebuy) or drops to zero (a cashout).
    if (deposit < p.onChainDeposit) return { ok: false, reason: 'a deposit is smaller than the save says' };
    if (deposit > p.onChainDeposit) credited.push({ p, amount: deposit - p.onChainDeposit, deposit });
  }
  // Decided on everything first, then changed, so a refusal leaves it untouched.
  let voided = false;
  if (gone.length) {
    if (isInHand(t)) { voidHand(t); voided = true; }
    t.players = t.players.filter(p => !gone.includes(p));
  }
  // A rebuy that reached the chain while the server was down. The player's own
  // message about it had nobody to go to.
  for (const c of credited) { c.p.chips += c.amount; c.p.onChainDeposit = c.deposit; }
  return {
    ok: true, voided,
    removed: gone.map(p => p.addr),
    credited: credited.map(c => ({ addr: c.p.addr, amount: c.amount })),
  };
}

/**
 * Cashouts the server owes. An entry is made in the same step that takes the
 * player out of their seat, saved before anything is signed, and removed once the
 * payment is confirmed. A stop at any point in between leaves the entry behind.
 *
 * Paying one again is safe: a signature is bound to the player's cashOutNonce,
 * and the escrow accepts each nonce once.
 */
export function createCashoutLedger({ now = () => Date.now(), ttlMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  const owed  = new Map();
  const keyOf = (tableId, addr) => `${tableId}:${String(addr).toLowerCase()}`;
  return {
    owe(tableId, addr, amount) {
      owed.set(keyOf(tableId, addr), { tableId: String(tableId), addr, amount, nonce: null, at: now() });
    },
    signed(tableId, addr, amount, nonce) {
      const e = owed.get(keyOf(tableId, addr));
      if (e && e.amount === amount) e.nonce = Number(nonce);
    },
    paid(tableId, addr) { owed.delete(keyOf(tableId, addr)); },
    load(list) {
      for (const c of list || []) {
        if (!/^\d+$/.test(String(c?.tableId)) || typeof c.addr !== 'string') continue;
        if (!(Number.isFinite(c.amount) && c.amount > 0)) continue;
        owed.set(keyOf(c.tableId, c.addr), {
          tableId: String(c.tableId), addr: c.addr, amount: c.amount,
          nonce: Number.isInteger(c.nonce) ? c.nonce : null, at: Number(c.at) || now(),
        });
      }
    },
    entries() {
      for (const [k, v] of owed) if (now() - v.at > ttlMs) owed.delete(k);
      return [...owed.values()];
    },
  };
}
