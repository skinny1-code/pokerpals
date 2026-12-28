// server/tableStore.js
// Keeps live tables on disk so a restart or a deploy does not wipe them.
//
// The game server holds every table in memory. Before this module, each deploy
// dropped the seats, the stacks and the hand in progress, and a chain-backed
// table came back at everyone's ORIGINAL deposit: whoever was ahead lost their
// winnings and whoever was behind got their losses back.
//
// File layout (DATA_DIR/tables.jsonl): one record per line, `<sha256> <json>`.
// The first line is a header. Every line carries its own checksum, so a file
// that is cut short or damaged costs only the lines that are damaged, and a
// damaged line is never half-read into a live table. The file is replaced by
// rename, so a crash during a write leaves the previous complete file.
//
// Hole cards and the undealt deck are sealed with AES-256-GCM under a key
// derived from the operator key. Stacks, bets and the board stay readable: they
// are what a person needs to sort out a dispute, and everyone at the table has
// seen them. Volume snapshots and backups therefore never contain a live deck.
// If the cards cannot be opened (the operator key was rotated, or the record
// was edited) the hand is called off and the bets go back; the stacks survive.
//
// Nothing here logs a card, and errors never quote a record.

import {
  readFileSync, writeSync, openSync, closeSync, fsyncSync, renameSync,
  mkdirSync, existsSync, readdirSync, unlinkSync, writeFileSync,
} from "fs";
import crypto from "crypto";
import { join } from "path";
import { makeDeck } from "./handEval.js";

export const FORMAT_VERSION = 1;
export const IN_HAND = ['preflop', 'flop', 'turn', 'river'];
const PHASES = ['waiting', ...IN_HAND, 'showdown'];
const BOARD_SIZE = { preflop: 0, flop: 3, turn: 4, river: 5 };
const KEEP_SET_ASIDE = 5;

export const isInHand = t => IN_HAND.includes(t.phase);

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// ─── Sealing the cards ───────────────────────────────────────────────────────
/** @param key 32 bytes  @param aad binds the box to one hand at one table */
export function sealCards(cards, key, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(JSON.stringify(cards), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

/** Returns the cards, or null when the box cannot be opened. */
export function openCards(sealed, key, aad) {
  try {
    const raw = Buffer.from(String(sealed), 'base64');
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
  } catch { return null; }
}

const aadFor = (id, handNonce) => `table:${id}:hand:${handNonce}`;

// ─── Table <-> plain record ──────────────────────────────────────────────────
/** Split a live table into what may be stored readable and what must be sealed. */
export function dumpTable(t) {
  const open = {
    id: String(t.id),
    name: t.name ?? null,
    config: t.config,
    isPermanent: !!t.isPermanent,
    isFreeroll: !!t.isFreeroll,
    playMoney: !!t.playMoney,
    room: t.room ?? null,
    creator: t.creator ?? null,
    isActive: !!t.isActive,
    phase: t.phase,
    community: t.community,
    pot: t.pot,
    maxBet: t.maxBet,
    lastRaiseAmount: t.lastRaiseAmount,
    dealerIdx: t.dealerIdx,
    actionIdx: t.actionIdx,
    handNonce: t.handNonce,
    streetActed: [...(t.streetActed || [])],
    wentToShowdown: !!t.wentToShowdown,
    showdownSeats: [...(t.showdownSeats || [])],
    // Set once this hand's result has gone out; see handleHandOver.
    settledNonce: t.settledNonce ?? null,
    handResult: t.phase === 'showdown' ? dumpResult(t.handResult) : null,
    busted: [...t.bustedSeats].map(([addr, b]) => ({ addr, seatIndex: b.seatIndex ?? null })),
    players: t.players.map(p => ({
      addr: p.addr,
      seatIndex: p.seatIndex ?? null,
      chips: p.chips,
      onChainDeposit: p.onChainDeposit,
      bet: p.bet,
      committed: p.committed,
      folded: !!p.folded,
      allIn: !!p.allIn,
      leaving: !!p.leaving,
      revealed: !!p.revealed,
      isBot: !!p.isBot,
      actionLabel: p.actionLabel || '',
      cashoutLockedUntil: p.cashoutLockedUntil ?? 0,
    })),
  };
  const dealt = t.players.some(p => p.hand?.length);
  const secret = dealt ? { deck: t.deck, hands: t.players.map(p => p.hand || []) } : null;
  return { open, secret };
}

function dumpResult(r) {
  if (!r) return null;
  return {
    winners: r.winners,
    pot: r.pot,
    payouts: [...(r.payouts || [])],
    results: r.results.map(x => ({ addr: x.p.addr, n: x.h.n })),
  };
}

/** Rebuild what handleHandOver needs, pointing at the restored players. */
function loadResult(r, players) {
  if (!r) return null;
  const results = r.results.map(x => ({ p: players.find(p => p.addr === x.addr), h: { n: x.n } }));
  if (results.some(x => !x.p)) return null;
  return { winners: r.winners, pot: r.pot, payouts: new Map(r.payouts), results };
}

const amountOk = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** Why this record cannot become a table, or null when its seats and stacks are sound. */
export function recordProblem(rec) {
  if (!rec || typeof rec !== 'object') return 'not a table';
  if (!/^\d+$/.test(String(rec.id))) return 'bad table id';
  if (!PHASES.includes(rec.phase)) return 'unknown phase';
  if (!Number.isInteger(rec.handNonce) || rec.handNonce < 0) return 'bad hand number';
  if (!rec.config || !(rec.config.bigBlind > 0) || !(rec.config.maxPlayers >= 2)) return 'bad config';
  if (!Array.isArray(rec.players) || !Array.isArray(rec.busted)) return 'bad seats';
  const addrs = new Set(), seats = new Set();
  for (const p of rec.players) {
    if (typeof p?.addr !== 'string' || !p.addr) return 'seat without an address';
    if (addrs.has(p.addr)) return 'one address in two seats';
    addrs.add(p.addr);
    if (p.seatIndex != null) {
      if (seats.has(p.seatIndex)) return 'two players in one seat';
      seats.add(p.seatIndex);
    }
    if (![p.chips, p.onChainDeposit, p.bet, p.committed].every(amountOk)) return 'bad stack';
  }
  return null;
}

/** Put a record's fields onto a fresh PokerTable. Sockets start empty. */
export function loadTable(t, rec, cards) {
  t.name        = rec.name ?? undefined;
  t.isPermanent = !!rec.isPermanent;
  t.isFreeroll  = !!rec.isFreeroll;
  t.playMoney   = !!rec.playMoney;
  t.room        = rec.room ?? null;
  t.creator     = rec.creator ?? null;
  t.isActive    = !!rec.isActive;
  for (const k of ['phase', 'pot', 'maxBet', 'lastRaiseAmount', 'dealerIdx', 'actionIdx', 'handNonce', 'settledNonce'])
    t[k] = rec[k];
  t.community      = [...(rec.community || [])];
  t.streetActed    = new Set(rec.streetActed || []);
  t.wentToShowdown = !!rec.wentToShowdown;
  t.showdownSeats  = new Set(rec.showdownSeats || []);
  t.deck           = cards?.deck ? [...cards.deck] : [];
  t.players = rec.players.map((p, i) => ({
    ...p, ws: null, hand: Array.isArray(cards?.hands?.[i]) ? [...cards.hands[i]] : [],
  }));
  t.bustedSeats = new Map(rec.busted.map(b => [b.addr, { seatIndex: b.seatIndex, ws: null }]));
  t.handResult  = loadResult(rec.handResult, t.players);
  return t;
}

/**
 * Why a hand in progress cannot be played on, or null when it can.
 * Every card must be accounted for exactly once: hole cards, board and deck
 * together are the 52 that were shuffled. Anything else and the hand is void.
 */
export function handProblem(t) {
  if (!isInHand(t)) return null;
  const n = t.players.length;
  if (n < 2) return 'too few players';
  if (!Number.isInteger(t.actionIdx) || t.actionIdx < 0 || t.actionIdx >= n) return 'nobody to act';
  if (t.community.length !== BOARD_SIZE[t.phase]) return 'board does not match the street';
  const cards = [...t.deck, ...t.community, ...t.players.flatMap(p => p.hand)];
  const full  = new Set(makeDeck());
  if (cards.length !== full.size || new Set(cards).size !== full.size || cards.some(c => !full.has(c)))
    return 'cards do not add up to one deck';
  // Chain tables carry wei-sized amounts as JS numbers, so allow for rounding.
  const bets = t.players.reduce((a, p) => a + p.committed, 0);
  if (Math.abs(bets - t.pot) > bets * 1e-9) return 'pot does not match the bets';
  return null;
}

/**
 * Call off the hand in progress and give every bet back. No result was ever
 * announced for it, so the hand number stays and the next deal reuses it.
 *
 * Someone who left mid-hand has already been cashed out for the rest of their
 * stack, so what they had bet cannot be returned to them. It stays on the table,
 * split between the players who were still in the hand.
 */
export function voidHand(t) {
  let orphaned = 0;
  for (const p of t.players) {
    if (p.leaving) orphaned += p.committed; else p.chips += p.committed;
  }
  if (orphaned > 0) {
    const stillIn = t.players.filter(p => !p.leaving && !p.folded);
    const heirs   = stillIn.length ? stillIn : t.players.filter(p => !p.leaving);
    const each    = heirs.length ? Math.floor(orphaned / heirs.length) : 0;
    heirs.forEach((p, i) => { p.chips += i === 0 ? orphaned - each * (heirs.length - 1) : each; });
  }
  t.players = t.players.filter(p => !p.leaving);
  for (const p of t.players)
    Object.assign(p, { hand: [], bet: 0, committed: 0, folded: false, allIn: false, revealed: false, actionLabel: '' });
  Object.assign(t, {
    phase: 'waiting', community: [], deck: [], pot: 0, maxBet: 0, lastRaiseAmount: 0,
    streetActed: new Set(), showdownSeats: new Set(), wentToShowdown: false, handResult: null,
  });
}

// ─── The file ────────────────────────────────────────────────────────────────
const line = obj => { const s = JSON.stringify(obj); return `${sha256(s)} ${s}\n`; };

function readLine(raw) {
  const cut = raw.indexOf(' ');
  if (cut !== 64) return null;
  const body = raw.slice(65);
  if (sha256(body) !== raw.slice(0, 64)) return null;
  try { return JSON.parse(body); } catch { return null; }
}

/**
 * @returns { ok:false, reason } or { ok:true, header, tables, cashouts, spent, damaged }
 * `damaged` counts the records the header promised that could not be read.
 */
export function parseSnapshot(text) {
  const lines  = String(text).split('\n').filter(Boolean);
  const header = lines.length ? readLine(lines[0]) : null;
  if (!header || header.k !== 'header') return { ok: false, reason: 'header is damaged' };
  if (header.v !== FORMAT_VERSION)      return { ok: false, reason: `format ${header.v}, this server reads ${FORMAT_VERSION}` };
  const tables = [], cashouts = [], spent = [];
  for (const raw of lines.slice(1)) {
    const rec = readLine(raw);
    if (rec?.k === 'table')   tables.push(rec.t);
    if (rec?.k === 'cashout') cashouts.push(rec.c);
    if (rec?.k === 'spent')   spent.push(rec.s);
  }
  const read = tables.length + cashouts.length + spent.length;
  return { ok: true, header, tables, cashouts, spent, damaged: Math.max(0, header.records - read) };
}

export function createTableStore({ dir, key, meta = {}, now = () => Date.now(), log = console }) {
  const file = join(dir, 'tables.jsonl');
  const status = { ok: true, file, lastSavedAt: null, lastError: null };
  const cache = new WeakMap(); // table -> { plain, text }, so only a changed table is sealed again
  let lastBody = null;

  function tableLine(t) {
    const { open, secret } = dumpTable(t);
    const plain = JSON.stringify([open, secret]);
    const hit = cache.get(t);
    if (hit?.plain === plain) return hit.text;
    const text = line({ k: 'table', t: {
      ...open, sealed: secret ? sealCards(secret, key, aadFor(open.id, open.handNonce)) : null,
    } });
    cache.set(t, { plain, text });
    return text;
  }

  // An empty table has nothing to lose: a seeded one is recreated at boot and a
  // chain one is read back from the escrow.
  const worthSaving = t => t.players.length > 0 || t.bustedSeats.size > 0;

  /**
   * @param durable flush to the disk itself before returning. Used before the
   *        operator signs or sends money, so the record can never lag behind it.
   * @param force   rewrite even if nothing changed, to refresh `savedAt`
   */
  function save({ tables, cashouts = [], spent = [], durable = false, force = false }) {
    try {
      const rows = [...cashouts].map(c => line({ k: 'cashout', c }));
      for (const s of spent) rows.push(line({ k: 'spent', s }));
      for (const t of tables) if (worthSaving(t)) rows.push(tableLine(t));
      const body = rows.join('');
      if (body === lastBody && !force) return true;
      const text = line({ k: 'header', v: FORMAT_VERSION, savedAt: now(), records: rows.length, ...meta }) + body;
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const tmp = `${file}.tmp`;
      const fd = openSync(tmp, 'w', 0o600);
      try { writeSync(fd, text); if (durable) fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file);
      if (durable) syncDir();
      lastBody = body;
      Object.assign(status, { ok: true, lastSavedAt: now(), lastError: null });
      return true;
    } catch (e) {
      // Play goes on. Losing the safety net must not take the game down with it,
      // but /health shows it, because the next restart would lose the tables.
      if (status.ok) log.error(`[tableStore] save failed, live tables are NOT protected: ${e.message}`);
      Object.assign(status, { ok: false, lastError: e.message });
      return false;
    }
  }

  function syncDir() {
    try { const d = openSync(dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* not supported everywhere */ }
  }

  /** Read the last save. Never throws. */
  function load() {
    let text;
    try { text = readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') return { ok: true, empty: true, tables: [], cashouts: [], spent: [], damaged: 0 };
      return { ok: false, reason: e.message };
    }
    const snap = parseSnapshot(text);
    if (!snap.ok) { setAside(text, 'unreadable'); return snap; }
    if (snap.damaged) setAside(text, 'damaged');
    return { ...snap, ageMs: Math.max(0, now() - snap.header.savedAt) };
  }

  /** Keep a copy of something that was not restored, for a person to look at. */
  function setAside(text, why) {
    try {
      writeFileSync(join(dir, `tables.set-aside.${now()}.${why}.jsonl`), text, { mode: 0o600 });
      const old = readdirSync(dir).filter(f => f.startsWith('tables.set-aside.')).sort();
      for (const f of old.slice(0, -KEEP_SET_ASIDE)) unlinkSync(join(dir, f));
    } catch (e) { log.error(`[tableStore] could not set a copy aside: ${e.message}`); }
  }

  const cardsOf = rec => (rec.sealed ? openCards(rec.sealed, key, aadFor(rec.id, rec.handNonce)) : null);

  return { save, load, setAside, cardsOf, status, line };
}
