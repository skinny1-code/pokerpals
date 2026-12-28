// server/spentDeposits.js
// Which escrow deposits have already been turned into chips and used up.
//
// PokerEscrow keeps a player's deposit on record after they have lost it all, and
// after the operator has signed their cashout, until that cashout is on chain. So
// a deposit above zero does not mean the player has chips coming. Reading it that
// way gave a busted player their first stack back without a payment, and gave
// someone who had just cashed out a second one.
//
// An entry is written when a seat with a real deposit ends: with nothing left
// (busted), or with a cashout (cashedOut). A player who is still seated needs
// none; their seat knows its own deposit. Saved with the tables, because the
// deposit outlives both the table in memory and the process.

const KEEP_AFTER_PAID_MS = 60 * 60 * 1000; // an RPC node can lag behind the payment

export function createSpentDeposits({ now = () => Date.now() } = {}) {
  const spent = new Map();
  const keyOf = (tableId, addr) => `${tableId}:${String(addr).toLowerCase()}`;
  const put = (tableId, addr, e) => {
    const k = keyOf(tableId, addr);
    // Once cashed out, always cashed out: the escrow pays a seat one time.
    if (!spent.get(k)?.cashedOut) spent.set(k, { tableId: String(tableId), addr, ...e });
  };
  return {
    /** Lost every chip. `deposit` is all they had put in, buy-in and rebuys. */
    busted(tableId, addr, deposit) { put(tableId, addr, { deposit, cashedOut: false }); },
    /** Left with a cashout, so nothing deposited here can be played again. */
    cashedOut(tableId, addr, deposit) { put(tableId, addr, { deposit, cashedOut: true }); },
    /** The cashout is on chain, where the deposit now reads zero. */
    paid(tableId, addr) {
      const e = spent.get(keyOf(tableId, addr));
      if (e) e.paidAt = now();
    },
    get(tableId, addr) { return spent.get(keyOf(tableId, addr)) ?? null; },
    /** How much of what the escrow holds for this player is still good for chips. */
    unspent(tableId, addr, onChainDeposit) {
      const e = spent.get(keyOf(tableId, addr));
      if (!e) return onChainDeposit;
      return e.cashedOut ? 0 : Math.max(0, onChainDeposit - e.deposit);
    },
    load(list) {
      for (const s of list || []) {
        if (!/^\d+$/.test(String(s?.tableId)) || typeof s.addr !== 'string') continue;
        if (!(Number.isFinite(s.deposit) && s.deposit >= 0)) continue;
        spent.set(keyOf(s.tableId, s.addr), {
          tableId: String(s.tableId), addr: s.addr, deposit: s.deposit, cashedOut: !!s.cashedOut,
          ...(s.paidAt ? { paidAt: Number(s.paidAt) } : {}),
        });
      }
    },
    entries() {
      for (const [k, v] of spent) if (v.paidAt && now() - v.paidAt > KEEP_AFTER_PAID_MS) spent.delete(k);
      return [...spent.values()];
    },
  };
}
