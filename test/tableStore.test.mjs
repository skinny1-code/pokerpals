/**
 * Saving and restoring live tables: the file format and the money rules.
 * Pure Node.js. Run: node test/tableStore.test.mjs
 * The real server going down and coming back is in test/tableRestart.test.mjs.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTableStore, parseSnapshot, recordProblem, loadTable, handProblem, voidHand, sealCards, openCards,
} from '../server/tableStore.js';
import { checkAgainstChain, createCashoutLedger } from '../server/tableRecovery.js';
import { createSpentDeposits } from '../server/spentDeposits.js';
import { makeDeck, shuffle } from '../server/handEval.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tables-'));
  try { await fn(dir); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.stack}`); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

const key    = crypto.randomBytes(32);
const quiet  = { error() {} };
const store  = (dir, o = {}) => createTableStore({ dir, key, log: quiet, meta: { escrow: '0xe' }, ...o });
const blank  = rec => ({ id: BigInt(rec.id), config: rec.config });
const chips  = t => t.players.reduce((a, p) => a + p.chips, 0) + t.pot;
const revive = (s, rec) => loadTable(blank(rec), rec, s.cardsOf(rec));

/** A three-handed hand on the flop: `a` raised, `b` called, `c` folded the blind. */
function midHand(id = 7n) {
  const deck = shuffle(makeDeck());
  const seat = (addr, i, x) => ({
    addr, ws: { live: true }, seatIndex: i, onChainDeposit: 1000, bet: 0, folded: false, allIn: false,
    leaving: false, revealed: false, actionLabel: '', cashoutLockedUntil: 0, hand: [deck.shift(), deck.shift()], ...x,
  });
  const players = [
    seat('0xa', 0, { chips: 900, committed: 100 }),
    seat('0xb', 3, { chips: 1150, committed: 100, cashoutLockedUntil: 12 }),
    seat('0xc', 5, { chips: 730, committed: 20, folded: true }),
  ];
  const community = [deck.shift(), deck.shift(), deck.shift()];
  return {
    id, name: null, config: { buyIn: 1000, bigBlind: 20, maxPlayers: 6, gameType: 0 },
    playMoney: false, isActive: true, creator: '0xa', phase: 'flop', deck, community, players,
    pot: 220, maxBet: 0, lastRaiseAmount: 0, dealerIdx: 0, actionIdx: 1, handNonce: 5,
    streetActed: new Set(['0xa']), showdownSeats: new Set(), wentToShowdown: false,
    bustedSeats: new Map([['0xd', { seatIndex: 1, ws: {} }]]), settledNonce: 4, handResult: null,
  };
}

console.log('save and restore');
await test('a hand in progress comes back exactly, without sockets', dir => {
  const t = midHand(), s = store(dir);
  assert.equal(s.save({ tables: [t], durable: true }), true);
  const snap = store(dir).load();
  const r = revive(s, snap.tables[0]);
  for (const k of ['id', 'phase', 'pot', 'maxBet', 'dealerIdx', 'actionIdx', 'handNonce', 'settledNonce', 'community', 'deck', 'streetActed', 'config'])
    assert.deepEqual(r[k], t[k], k);
  assert.deepEqual(r.players.map(p => [p.addr, p.seatIndex, p.chips, p.committed, p.folded, p.cashoutLockedUntil, p.hand, p.ws]),
    t.players.map(p => [p.addr, p.seatIndex, p.chips, p.committed, p.folded, p.cashoutLockedUntil, p.hand, null]));
  assert.deepEqual([...r.bustedSeats], [['0xd', { seatIndex: 1, ws: null }]]);
  assert.equal(handProblem(r), null);
});
await test('no hole card and no undealt card is readable in the file', dir => {
  const t = midHand(), s = store(dir);
  s.save({ tables: [t] });
  const text = readFileSync(s.status.file, 'utf8');
  for (const c of [...t.deck, ...t.players.flatMap(p => p.hand)]) assert.ok(!text.includes(`"${c}"`), 'a hidden card is readable');
  for (const c of t.community) assert.ok(text.includes(`"${c}"`), 'the board is public');
  assert.equal(statSync(s.status.file).mode & 0o077, 0, 'only the server user can read the file');
});
await test('cards sealed for one hand do not open for another, or under another key', () => {
  const box = sealCards({ deck: ['AH'] }, key, 'table:7:hand:5');
  assert.deepEqual(openCards(box, key, 'table:7:hand:5'), { deck: ['AH'] });
  assert.equal(openCards(box, key, 'table:7:hand:6'), null);
  assert.equal(openCards(box, crypto.randomBytes(32), 'table:7:hand:5'), null);
  assert.equal(openCards('', key, 'x'), null);
});
await test('wei-sized stacks survive unchanged', dir => {
  const t = midHand(), s = store(dir);
  t.players[0].chips = 1234567890123456789012; t.players[1].chips = 0.1 + 0.2;
  s.save({ tables: [t] });
  const r = revive(s, s.load().tables[0]);
  assert.equal(r.players[0].chips, 1234567890123456789012);
  assert.equal(r.players[1].chips, 0.1 + 0.2);
});
await test('empty tables are not saved, and an unchanged table is not rewritten', dir => {
  const t = midHand(), s = store(dir);
  s.save({ tables: [t, { ...midHand(8n), players: [], bustedSeats: new Map() }] });
  assert.equal(s.load().tables.length, 1);
  const before = statSync(s.status.file).ino;
  s.save({ tables: [t] });
  assert.equal(statSync(s.status.file).ino, before);
  t.players[0].chips--;
  s.save({ tables: [t] });
  assert.equal(s.load().tables[0].players[0].chips, 899);
});
await test('a failing disk is reported and does not throw', () => {
  const s = store('/dev/null/nowhere');
  assert.equal(s.save({ tables: [midHand()] }), false);
  assert.equal(s.status.ok, false);
});

console.log('damaged files');
await test('cut short at every possible point: never a wrong table, never a throw', dir => {
  const s = store(dir);
  const all = [midHand(1n), midHand(2n), midHand(3n)];
  s.save({ tables: all, cashouts: [{ tableId: '9', addr: '0xe', amount: 5, nonce: 0, at: 1 }] });
  const text = readFileSync(s.status.file, 'utf8');
  const whole = new Map(parseSnapshot(text).tables.map(t => [t.id, JSON.stringify(t)]));
  assert.equal(whole.size, 3);
  for (let cut = 0; cut < text.length; cut++) {
    const snap = parseSnapshot(text.slice(0, cut));
    if (!snap.ok) continue;
    for (const t of snap.tables) assert.equal(JSON.stringify(t), whole.get(t.id));
    // Only the very last newline can go missing without losing a record.
    if (cut < text.length - 1) assert.ok(snap.damaged >= 1, `cut at ${cut} went unnoticed`);
  }
});
await test('one damaged table does not take the others with it, and a copy is kept', dir => {
  const s = store(dir);
  s.save({ tables: [midHand(1n), midHand(2n)] });
  const lines = readFileSync(s.status.file, 'utf8').split('\n');
  lines[1] = lines[1].replace('"chips":900', '"chips":999900');
  writeFileSync(s.status.file, lines.join('\n'));
  const snap = store(dir).load();
  assert.deepEqual(snap.tables.map(t => t.id), ['2']);
  assert.equal(snap.damaged, 1);
  assert.equal(readdirSync(dir).filter(f => f.includes('set-aside')).length, 1);
});
await test('no file, an empty file, garbage and a newer format', dir => {
  const s = store(dir);
  assert.equal(s.load().empty, true);
  for (const text of ['', 'garbage', '{}\n{}\n', s.line({ k: 'header', v: 99, savedAt: 1, records: 0 })]) {
    writeFileSync(s.status.file, text);
    assert.equal(s.load().ok, false);
  }
});
await test('records that make no sense are refused', dir => {
  const s = store(dir);
  s.save({ tables: [midHand()] });
  const good = s.load().tables[0];
  assert.equal(recordProblem(good), null);
  const bad = f => { const r = structuredClone(good); f(r); return recordProblem(r); };
  assert.ok(bad(r => { r.players[0].chips = -1; }));
  assert.ok(bad(r => { r.players[0].chips = null; }));   // what NaN becomes in JSON
  assert.ok(bad(r => { r.players[1].addr = '0xa'; }));
  assert.ok(bad(r => { r.players[1].seatIndex = 0; }));
  assert.ok(bad(r => { r.phase = 'dealing'; }));
  assert.ok(bad(r => { r.id = '../../etc'; }));
  assert.ok(recordProblem(null));
});

console.log('calling off a hand');
await test('a hand with a missing, doubled or foreign card is not playable', () => {
  const bad = f => { const t = midHand(); f(t); return handProblem(t); };
  assert.equal(bad(() => {}), null);
  assert.ok(bad(t => t.deck.pop()));
  assert.ok(bad(t => { t.deck[0] = t.players[0].hand[0]; }));
  assert.ok(bad(t => { t.deck[0] = 'ZZ'; }));
  assert.ok(bad(t => { t.phase = 'river'; }));
  assert.ok(bad(t => { t.pot += 1; }));
  assert.ok(bad(t => { t.actionIdx = 3; }));
});
await test('every bet goes back, folded or not, and the hand number stays', () => {
  const t = midHand(), before = chips(t);
  voidHand(t);
  assert.deepEqual(t.players.map(p => p.chips), [1000, 1250, 750]);
  assert.equal(chips(t), before);
  assert.deepEqual([t.phase, t.pot, t.handNonce, t.deck.length], ['waiting', 0, 5, 0]);
  assert.ok(t.players.every(p => !p.hand.length && !p.folded && p.committed === 0));
});
await test('what a departed player had bet stays on the table and is not paid twice', () => {
  const t = midHand();
  Object.assign(t.players[2], { leaving: true, chips: 0, committed: 21 }); t.pot = 221;
  const before = chips(t);
  voidHand(t);
  assert.deepEqual(t.players.map(p => [p.addr, p.chips]), [['0xa', 1011], ['0xb', 1260]]);
  assert.equal(chips(t), before);
});

console.log('checking against the escrow');
const chain = ({ status = 1, nonce = 5, deposits = {} } = {}) => ({
  getTableInfo: async id => [id, 1000n, 20n, 6n, 0n, BigInt(status), 3000n, BigInt(nonce), 3n],
  getPlayerDeposit: async (_id, a) => BigInt(deposits[a] ?? 1000),
});
await test('stacks from the save win over the original deposits', async () => {
  const t = midHand(), was = JSON.stringify(t.players);
  assert.deepEqual(await checkAgainstChain(t, chain()), { ok: true, voided: false, removed: [], credited: [] });
  assert.equal(JSON.stringify(t.players), was);
});
await test('an out-of-date save is refused: later hands were settled, or the table closed', async () => {
  assert.equal((await checkAgainstChain(midHand(), chain({ nonce: 6 }))).ok, false);
  assert.equal((await checkAgainstChain(midHand(), chain({ status: 2 }))).ok, false);
  // One ahead is right for a finished hand whose settlement already landed.
  assert.equal((await checkAgainstChain({ ...midHand(), phase: 'showdown' }, chain({ nonce: 6 }))).ok, true);
  assert.equal((await checkAgainstChain(midHand(), chain({ nonce: 0 }))).ok, true);
});
await test('a player the escrow has already paid loses the seat, the others their bets back', async () => {
  const t = midHand();
  const v = await checkAgainstChain(t, chain({ deposits: { '0xa': 0 } }));
  assert.deepEqual([v.ok, v.voided, v.removed], [true, true, ['0xa']]);
  assert.deepEqual(t.players.map(p => [p.addr, p.chips]), [['0xb', 1250], ['0xc', 750]]);
});
await test('a rebuy made while the server was down is credited once', async () => {
  const t = midHand(), c = chain({ deposits: { '0xb': 1500 } });
  assert.deepEqual((await checkAgainstChain(t, c)).credited, [{ addr: '0xb', amount: 500 }]);
  assert.deepEqual((await checkAgainstChain(t, c)).credited, []);
  assert.equal(t.players[1].chips, 1650);
});
await test('an unreachable chain throws and changes nothing', async () => {
  const t = midHand(), was = JSON.stringify(t.players);
  await assert.rejects(checkAgainstChain(t, { ...chain({ deposits: { '0xa': 0 } }), getPlayerDeposit: async () => { throw new Error('down'); } }));
  assert.equal(JSON.stringify(t.players), was);
});
await test('owed cashouts survive a save and drop bad entries', () => {
  const a = createCashoutLedger();
  a.owe(1n, '0xA', 500); a.owe(2n, '0xB', 70); a.signed(2n, '0xb', 70, 3);
  const b = createCashoutLedger();
  b.load(JSON.parse(JSON.stringify([...a.entries(), { tableId: 'x', addr: '0xc', amount: 1 }, { tableId: '1', addr: '0xc', amount: -1 }])));
  assert.deepEqual(b.entries().map(e => [e.tableId, e.addr, e.amount, e.nonce]), [['1', '0xA', 500, null], ['2', '0xB', 70, 3]]);
  b.paid(1n, '0xa');
  assert.equal(b.entries().length, 1);
});

console.log('deposits that were already played');
await test('a deposit is good for chips once, and a rebuy for what it added', () => {
  const s = createSpentDeposits();
  assert.equal(s.unspent(1n, '0xA', 1000), 1000, 'a first buy-in');
  s.busted(1n, '0xA', 1000);
  assert.equal(s.unspent('1', '0xa', 1000), 0);
  assert.equal(s.unspent(1n, '0xa', 1500), 500);
  assert.equal(s.unspent(2n, '0xa', 1000), 1000, 'another table');
  s.busted(1n, '0xa', 1500);
  assert.equal(s.unspent(1n, '0xa', 1500), 0);
});
await test('a cashout ends it for good, even if the seat is reported empty afterwards', () => {
  const s = createSpentDeposits();
  s.cashedOut(1n, '0xa', 1000); s.busted(1n, '0xa', 1000);
  assert.equal(s.unspent(1n, '0xa', 9000), 0);
});
await test('spent deposits survive a save, and one is dropped an hour after its cashout landed', dir => {
  let at = 1000;
  const a = createSpentDeposits({ now: () => at }), s = store(dir);
  a.busted(1n, '0xa', 1000); a.cashedOut(1n, '0xb', 700); a.paid(1n, '0xb');
  s.save({ tables: [midHand()], spent: a.entries() });
  const snap = s.load();
  assert.deepEqual([snap.damaged, snap.tables.length, snap.spent.length], [0, 1, 2]);
  const b = createSpentDeposits({ now: () => at });
  b.load([...snap.spent, { tableId: 'x', addr: '0xc', deposit: 1 }, { tableId: '1', addr: '0xc', deposit: null }]);
  assert.deepEqual(b.entries(), a.entries());
  at += 3_600_001;
  assert.deepEqual(b.entries().map(e => e.addr), ['0xa']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
