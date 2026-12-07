// src/lib/roomGate.js
// Pure helpers for NFT-gated private rooms. Shared by the rooms lobby, the
// create-table modal and the table page; no React, no chain access, so the
// wording a player sees about why they can or cannot sit is unit-tested.
//
// On-chain truth: TableRegistry.canSit(roomId, player) is true when the room
// is leased, unexpired, and either ungated or `IERC721(nftGate).balanceOf(player) > 0`.
// PokerEscrow.buyIn enforces it for any table created with a roomId. Everything
// here only *describes* that rule so a player learns about it before a buy-in
// reverts, not after.

export const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

export function isGated(nftGate) {
  return !!nftGate && String(nftGate).toLowerCase() !== ZERO_ADDR;
}

export function shortAddr(a) {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '';
}

/** Human name for a gate collection from whatever the probe returned. */
export function collectionLabel({ gate, name, symbol } = {}) {
  const n = (name || '').trim();
  const s = (symbol || '').trim();
  if (n && s && n.toLowerCase() !== s.toLowerCase()) return `${n} (${s})`;
  if (n) return n;
  if (s) return s;
  return gate ? `collection ${shortAddr(gate)}` : 'this collection';
}

/**
 * Describe a room's gate for the connected wallet.
 *
 * @param {object} p
 * @param {string} p.gate        room.nftGate
 * @param {string} [p.name]      ERC-721 name(), if the probe got one
 * @param {string} [p.symbol]    ERC-721 symbol(), if the probe got one
 * @param {bigint|number|null} [p.balance]  balanceOf(connected), null if unknown
 * @param {boolean} [p.connected]  wallet connected?
 * @param {boolean} [p.loading]    probe still in flight?
 * @returns {{ gated:boolean, status:string, collection:string, canSit:boolean|null, hint:string }}
 *   status: 'open' | 'disconnected' | 'loading' | 'holder' | 'not-holder' | 'unknown'
 */
export function describeGate({ gate, name, symbol, balance = null, connected = false, loading = false } = {}) {
  if (!isGated(gate)) {
    return { gated: false, status: 'open', collection: '', canSit: true, hint: 'Open to all verified players.' };
  }
  const collection = collectionLabel({ gate, name, symbol });
  if (!connected) {
    return { gated: true, status: 'disconnected', collection, canSit: null,
      hint: `Holders of ${collection} only — connect your wallet to check.` };
  }
  if (loading) {
    return { gated: true, status: 'loading', collection, canSit: null,
      hint: `Holders of ${collection} only — checking your wallet…` };
  }
  if (balance === null || balance === undefined) {
    return { gated: true, status: 'unknown', collection, canSit: null,
      hint: `Holders of ${collection} only — could not read your balance.` };
  }
  const n = typeof balance === 'bigint' ? balance : BigInt(Math.max(0, Math.floor(Number(balance) || 0)));
  if (n > 0n) {
    return { gated: true, status: 'holder', collection, canSit: true,
      hint: `You hold ${n.toString()} ${collection} — you can sit here.` };
  }
  return { gated: true, status: 'not-holder', collection, canSit: false,
    hint: `Holders of ${collection} only — you don't hold one, so buy-in would be refused.` };
}

/**
 * Validate what a lessee typed into the "NFT gate" box against a live probe of
 * that address. A room gated on an address that is not an ERC-721 can never be
 * sat at: canSit() reverts (no code / no balanceOf) or returns false forever,
 * yet the lease fee is still charged. This mirrors the deploy-time stablecoin
 * guard: refuse an address that does not behave like the contract it claims to be.
 *
 * @param {object} p
 * @param {string} p.input          raw text from the field
 * @param {boolean} p.validAddress  isAddress(input)
 * @param {boolean} [p.loading]
 * @param {boolean|null} [p.hasCode]      bytecode present at the address (null = unknown)
 * @param {boolean|null} [p.balanceOk]    balanceOf(someAddress) returned without reverting
 * @param {string} [p.name]
 * @param {string} [p.symbol]
 * @returns {{ ok:boolean, level:'none'|'ok'|'warn'|'error', message:string }}
 */
export function validateGateProbe({ input, validAddress, loading = false, hasCode = null, balanceOk = null, name, symbol } = {}) {
  const text = (input || '').trim();
  if (!text) return { ok: true, level: 'none', message: '' };
  if (!validAddress) {
    return { ok: false, level: 'error',
      message: 'Not a valid address — leave blank for an open room, or enter a valid 0x… contract address.' };
  }
  if (text.toLowerCase() === ZERO_ADDR) return { ok: true, level: 'none', message: '' };
  if (loading) return { ok: false, level: 'warn', message: 'Checking that address…' };
  if (hasCode === false) {
    return { ok: false, level: 'error',
      message: 'No contract at this address on this network — nobody could ever sit in the room.' };
  }
  if (balanceOk === false) {
    return { ok: false, level: 'error',
      message: 'This contract has no ERC-721 balanceOf — it is not an NFT collection, so the gate would reject everyone.' };
  }
  if (balanceOk === null && hasCode === null) {
    return { ok: false, level: 'warn', message: 'Could not verify this address — check your network connection.' };
  }
  const label = collectionLabel({ gate: text, name, symbol });
  if (!name && !symbol) {
    return { ok: true, level: 'warn',
      message: `Contract found but it reports no name or symbol — double-check this is ${label}.` };
  }
  return { ok: true, level: 'ok', message: `Gate: ${label}. Only wallets holding one can buy in.` };
}

/** Tables (from /tables or TABLE_LIST) that belong to a given room. */
export function tablesInRoom(tables, roomId) {
  const id = String(roomId ?? '');
  if (!id || id === '0') return [];
  return (tables || []).filter(t => t && t.room && String(t.room.roomId) === id);
}

/**
 * Buy-in sanity for a table opened inside a room: the room's min/max buy-in
 * (0 = unset) and the escrow's own "buy-in >= 10 × big blind" rule.
 * Returns an error string, or null when the values are acceptable.
 */
export function roomBuyInError({ buyIn, bigBlind, minBuyIn = 0, maxBuyIn = 0 } = {}) {
  const b  = Number(buyIn), bb = Number(bigBlind);
  if (!Number.isFinite(b) || !Number.isFinite(bb) || bb <= 0 || b <= 0) return 'Enter a buy-in and big blind.';
  if (b < bb * 10) return `Buy-in must be at least 10× the big blind (${bb * 10}).`;
  if (minBuyIn > 0 && b < minBuyIn) return `This room requires a buy-in of at least ${minBuyIn}.`;
  if (maxBuyIn > 0 && b > maxBuyIn) return `This room caps the buy-in at ${maxBuyIn}.`;
  return null;
}
