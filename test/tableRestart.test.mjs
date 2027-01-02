/**
 * The real game server, stopped and started again with players at the table.
 * Run: node test/tableRestart.test.mjs   (needs `npm install`, no chain)
 *
 * Boots server/index.js as its own process against a small in-process stand-in
 * for the chain that keeps the escrow's rules on deposits, cashout nonces and
 * signatures. Players are plain WebSocket clients.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ethers } from 'ethers';

const ROOT     = fileURLToPath(new URL('..', import.meta.url));
const ESCROW   = '0x00000000000000000000000000000000000e5c70';
const CHAIN_ID = 31337;
const OPERATOR = ethers.Wallet.createRandom();
const sleep    = ms => new Promise(r => setTimeout(r, ms));

// Mostly waiting on timers, so a few run side by side, each with its own server.
const SIDE_BY_SIDE = 4;
const scope = new AsyncLocalStorage(); // { cleanups, server } of the running test
const plan  = [];
const test  = (name, fn) => { if (!process.argv[2] || name.includes(process.argv[2])) plan.push({ name, fn }); };
const cleanup = fn => scope.getStore().cleanups.push(fn);

async function runAll() {
  let failed = 0;
  const queue = [...plan];
  await Promise.all(Array.from({ length: SIDE_BY_SIDE }, async () => {
    for (let t; (t = queue.shift());) await scope.run({ cleanups: [] }, async () => {
      const here = scope.getStore();
      try { await t.fn(); console.log(`  ✅ ${t.name}`); }
      catch (e) {
        failed++;
        const log = here.server?.log.split('\n').slice(-30).map(l => `     | ${l}`).join('\n') || '';
        console.log(`  ❌ ${t.name}\n     ${e.stack}\n${log}`);
      }
      for (const c of here.cleanups.reverse()) await c();
    });
  }));
  console.log(`\n${plan.length - failed} passed, ${failed} failed`);
  process.exit(failed || !plan.length ? 1 : 0);
}

async function until(what, fn, ms = 12_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

// ─── The chain ───────────────────────────────────────────────────────────────
const ABI = new ethers.Interface([
  'function getTableInfo(uint256 id) view returns (uint256,uint256,uint256,uint8,uint8,uint8,uint256,uint256,uint8)',
  'function getPlayerDeposit(uint256 tableId, address player) view returns (uint256)',
  'function cashOutNonce(uint256,address) view returns (uint256)',
  'function cashOut(uint256 tableId, address player, uint256 amount, uint256 nonce, bytes sig)',
]);
class Chain {
  tables = new Map(); paid = []; receipts = new Map(); down = false; hold = null;
  open(id, players, x = {}) {
    this.tables.set(String(id), { status: 1, nonce: 0, pot: players.length * 1000,
      deposits: new Map(players.map(p => [p.addr, 1000])), cashNonce: new Map(), ...x });
  }
  /** PokerEscrow.cashOut, with its requires. */
  cashOut([id, player, amount, nonce, sig], dry = false) {
    const t = this.tables.get(String(id)), who = player.toLowerCase();
    const have = t.cashNonce.get(who) || 0;
    if (!(t.deposits.get(who) > 0))     throw new Error('Not seated');
    if (Number(nonce) !== have)         throw new Error('Bad nonce');
    if (Number(amount) > t.pot)         throw new Error('Exceeds pot');
    const digest = ethers.solidityPackedKeccak256(
      ['string', 'uint256', 'address', 'uint256', 'address', 'uint256', 'uint256'],
      ['CASHOUT', BigInt(CHAIN_ID), ESCROW, BigInt(id), who, BigInt(amount), BigInt(nonce)]);
    if (ethers.verifyMessage(ethers.getBytes(digest), sig).toLowerCase() !== OPERATOR.address.toLowerCase()) throw new Error('InvalidSig');
    if (dry) return;
    t.cashNonce.set(who, have + 1); t.deposits.set(who, 0); t.pot -= Number(amount);
    this.paid.push([who, Number(amount)]);
  }
  /** PokerEscrow.settle, with its requires. Anyone holding a signature can send it. The rake is left out. */
  settle([id, nonce, pot, winners, shares, sig]) {
    const t = this.tables.get(String(id));
    if (Number(nonce) !== t.nonce)      throw new Error('Bad nonce');
    if (!(pot > 0 && pot <= t.pot))     throw new Error('Bad pot');
    const digest = ethers.solidityPackedKeccak256(
      ['uint256', 'address', 'uint256', 'uint256', 'uint256', 'address[]', 'uint256[]'],
      [BigInt(CHAIN_ID), ESCROW, BigInt(id), BigInt(nonce), BigInt(pot), winners, shares.map(BigInt)]);
    if (ethers.verifyMessage(ethers.getBytes(digest), sig).toLowerCase() !== OPERATOR.address.toLowerCase()) throw new Error('InvalidSig');
    t.nonce++; t.pot -= pot;
    winners.forEach((w, i) => this.paid.push([w.toLowerCase(), Math.floor(pot * shares[i] / 1000)]));
  }
  /** PokerEscrow.rebuy */
  rebuy(id, { addr }, amount) {
    const t = this.tables.get(String(id));
    if (!(t.deposits.get(addr) > 0))    throw new Error('Not seated');
    t.deposits.set(addr, t.deposits.get(addr) + amount); t.pot += amount;
  }
  paidTo({ addr }) { return this.paid.filter(([a]) => a === addr).reduce((n, [, x]) => n + x, 0); }
  call(data) {
    const { name, args } = ABI.parseTransaction({ data });
    const t = this.tables.get(String(args[0]));
    if (name === 'cashOut') { this.cashOut(args, true); return '0x'; }
    if (name === 'getTableInfo') return ABI.encodeFunctionResult(name, t
      ? [BigInt(args[0]), 1000n, 20n, 6n, 0n, BigInt(t.status), BigInt(t.pot), BigInt(t.nonce), BigInt(t.deposits.size)]
      : [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n]);
    const who = args[1].toLowerCase();
    if (name === 'getPlayerDeposit') return ABI.encodeFunctionResult(name, [BigInt(t?.deposits.get(who) || 0)]);
    return ABI.encodeFunctionResult(name, [BigInt(t?.cashNonce.get(who) || 0)]);
  }
  async rpc({ id, method, params = [] }) {
    if (this.down) throw new Error('chain is down');
    const hash32 = '0x' + '11'.repeat(32);
    switch (method) {
      case 'eth_chainId':               return '0x' + CHAIN_ID.toString(16);
      case 'net_version':               return String(CHAIN_ID);
      case 'eth_blockNumber':           return '0x10';
      case 'eth_getBalance':            return '0x8ac7230489e80000';
      case 'eth_gasPrice':
      case 'eth_maxPriorityFeePerGas':  return '0x1';
      case 'eth_getTransactionCount':   return '0x' + this.receipts.size.toString(16);
      case 'eth_getBlockByNumber':      return { number: '0x10', hash: hash32, parentHash: hash32, timestamp: '0x1', nonce: '0x0000000000000000',
        difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: ESCROW, extraData: '0x', baseFeePerGas: '0x1', transactions: [] };
      case 'eth_estimateGas':           this.call(params[0].data); return '0x30d40';
      case 'eth_call': {
        const { name } = ABI.parseTransaction({ data: params[0].data }) || {};
        if (name === 'cashOutNonce' && this.hold) await this.hold;
        return this.call(params[0].data);
      }
      case 'eth_sendRawTransaction': {
        const tx = ethers.Transaction.from(params[0]);
        this.cashOut(ABI.parseTransaction({ data: tx.data }).args);
        this.receipts.set(tx.hash, { transactionHash: tx.hash, transactionIndex: '0x0', blockHash: hash32, blockNumber: '0x10', from: OPERATOR.address,
          to: ESCROW, contractAddress: null, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', logs: [], logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2' });
        return tx.hash;
      }
      case 'eth_getTransactionReceipt': return this.receipts.get(params[0]) || null;
      default:                          return null;
    }
  }
  async listen() {
    this.http = createServer(async (req, res) => {
      let body = ''; for await (const c of req) body += c;
      const one = async q => { try { return { jsonrpc: '2.0', id: q.id, result: await this.rpc(q) }; }
        catch (e) { return { jsonrpc: '2.0', id: q.id, error: { code: 3, message: `execution reverted: ${e.message}`, data: '0x' } }; } };
      const q = JSON.parse(body);
      const out = Array.isArray(q) ? await Promise.all(q.map(one)) : await one(q);
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
    });
    await new Promise(r => this.http.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${this.http.address().port}`;
    cleanup(() => { this.http.closeAllConnections(); this.http.close(); });
    return this;
  }
}

// ─── The server ──────────────────────────────────────────────────────────────
class Server {
  constructor(chain, env = {}) {
    this.dir  = mkdtempSync(join(tmpdir(), 'pokerpals-'));
    this.port = 20_000 + crypto.randomInt(30_000);
    this.env  = {
      PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS || '', NODE_ENV: 'test', PORT: this.port, DATA_DIR: this.dir,
      CHAIN_ID, RPC_URL: chain.url, NEXT_PUBLIC_ESCROW: ESCROW, OPERATOR_PRIVATE_KEY: OPERATOR.privateKey,
      HAND_RESTART_DELAY_MS: 600, TABLE_RECONNECT_MS: 2500, ...env,
    };
    this.file = join(this.dir, 'tables.jsonl');
    scope.getStore().server = this;
    cleanup(async () => { await this.stop('SIGKILL'); rmSync(this.dir, { recursive: true, force: true }); });
  }
  async start(env = {}) {
    this.log = '';
    this.proc = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...this.env, ...env } });
    this.exited = new Promise(r => this.proc.on('exit', (code, sig) => { this.proc = null; r({ code, sig }); }));
    for (const s of [this.proc.stdout, this.proc.stderr]) s.on('data', d => { this.log += d; });
    await until('the server to listen', () => this.log.includes('PokerPals WS server on') || (!this.proc && Promise.reject(new Error(this.log))));
    return this;
  }
  async stop(signal) { if (!this.proc) return this.exited; this.proc.kill(signal); return this.exited; }
  async health() { return (await fetch(`http://127.0.0.1:${this.port}/health`)).json(); }
  saved(id) { return records(readFileSync(this.file, 'utf8')).find(r => r.k === 'table' && r.t.id === String(id))?.t; }
  /** Change the saved file the way a person or a backup could: valid checksums, other contents. */
  edit(fn) {
    const recs = records(readFileSync(this.file, 'utf8'));
    for (const r of recs) fn(r);
    writeFileSync(this.file, recs.map(r => { const s = JSON.stringify(r); return `${crypto.createHash('sha256').update(s).digest('hex')} ${s}\n`; }).join(''));
  }
  asides() { return readdirSync(this.dir).filter(f => f.includes('set-aside')); }
}
const records = text => text.split('\n').filter(Boolean).map(l => JSON.parse(l.slice(65)));

// ─── The players ─────────────────────────────────────────────────────────────
class Player {
  constructor() { this.wallet = ethers.Wallet.createRandom(); this.addr = this.wallet.address.toLowerCase(); this.msgs = []; }
  /** Connect and sign in. Like the browser, use the session pass once there is one. */
  async connect(server) {
    this.msgs = []; this.state = null; this.closed = null;
    this.ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    this.ws.onclose = e => { this.closed = e.code; };
    this.ws.onerror = () => {};
    this.ws.onmessage = e => { const m = JSON.parse(e.data); this.msgs.push(m); if (m.type === 'GAME_STATE') this.state = m.state; };
    cleanup(() => this.ws.close());
    const { nonce } = await this.got('AUTH_CHALLENGE');
    this.send('AUTH', { address: this.wallet.address, ...(this.pass ? { token: this.pass } : { signature: await this.wallet.signMessage(`PVP-AUTH:${nonce}`) }) });
    this.pass = (await this.got('AUTH_OK')).sessionToken;
    return this;
  }
  got(type, ms) { return until(`${type} (have ${this.msgs.map(m => m.type + (m.error ? `:${m.error}` : ''))})`, () => this.msgs.find(m => m.type === type), ms); }
  send(type, payload) { this.ws.send(JSON.stringify({ type, payload })); }
  async sit(tableId, seatIndex) { this.table = String(tableId); this.send('JOIN_TABLE', { tableId: this.table, seatIndex, buyInAmount: 1000 }); await this.got('GAME_STATE'); return this; }
  /** What the browser does by itself after losing the server. */
  async comeBack(server) { await this.connect(server); this.send('JOIN_TABLE', { tableId: this.table }); await this.got('GAME_STATE'); return this; }
  act(action, amount) { this.send('ACTION', { tableId: this.table, action, amount }); }
  get me() { return this.state?.players.find(p => p.addr === this.addr); }
}

async function setUp({ table = 9001, env, chainTable, players = 2 } = {}) {
  const chain = await new Chain().listen();
  const ps = Array.from({ length: players }, () => new Player());
  if (chainTable) chain.open(table, ps, chainTable === true ? {} : chainTable);
  const server = await new Server(chain, env).start();
  for (const [i, p] of ps.entries()) { await p.connect(server); await p.sit(table, i * 2); }
  await until('cards', () => ps.every(p => p.state?.phase === 'preflop' && p.me?.hand.length === 2));
  return { chain, server, ps };
}
const turnOf  = ps => ps.find(p => p.addr === p.state?.activeAddr);
const onTable = s => s.players.reduce((a, p) => a + p.chips, 0) + (s.phase === 'waiting' || s.phase === 'showdown' ? 0 : s.pot);

/** Play check/call until `phase`, at a pace the server accepts. */
async function playTo(phase, ps) {
  await until(phase, async () => {
    if (ps.every(p => p.state.phase === phase)) return true;
    const p = turnOf(ps);
    if (p) { const s = p.state; p.act(s.maxBet > p.me.bet ? 'call' : 'check'); await until('the action to land', () => p.state !== s); await sleep(110); }
    return false;
  });
}
/** Raise 100 preflop, see the flop, bet 60 and leave it unanswered. */
async function midHand(ps) {
  const a = turnOf(ps); a.act('raise', 100);
  await until('the raise', () => ps.every(p => p.state.maxBet === 120)); await sleep(110);
  await playTo('flop', ps);
  await until('turn', () => turnOf(ps));
  const b = turnOf(ps); b.act('raise', 60);
  await until('the bet', () => ps.every(p => p.state.maxBet === 60 && p.state.activeAddr !== b.addr)); await sleep(110);
}
const picture = ps => ps.map(p => ({
  hand: p.me.hand, chips: p.me.chips, seat: p.me.seatIndex, pot: p.state.pot, board: p.state.community,
  phase: p.state.phase, nonce: p.state.handNonce, bets: p.state.players.map(x => [x.addr, x.bet, x.chips]),
}));

// A restart in the middle of a hand

for (const [signal, how] of [['SIGKILL', 'a crash'], ['SIGINT', 'a deploy']]) {
  test(`${how}: same cards, board, bets, stacks and turn, and the hand plays out`, async () => {
    const { server, ps } = await setUp();
    await midHand(ps);
    const before = picture(ps), actor = turnOf(ps).addr, total = onTable(ps[0].state);
    const text = readFileSync(server.file, 'utf8');
    for (const c of ps.flatMap(p => p.me.hand)) assert.ok(!text.includes(`"${c}"`), 'a hole card is readable on disk');

    const exit = await server.stop(signal);
    if (signal === 'SIGINT') {
      assert.equal(exit.code, 0);
      await until('the goodbye', () => ps.every(p => p.closed));
      assert.ok(ps.every(p => p.closed === 1012), `closed with ${ps.map(p => p.closed)}`);
    }
    await server.start();

    await ps[0].comeBack(server);
    assert.equal(ps[0].state.resuming.waitingFor, 1);
    assert.equal(ps[0].state.activeAddr, null, 'nobody is on the clock while the table waits');
    ps[0].act('fold');
    assert.match((await ps[0].got('ERROR')).error, /restarted/);
    await ps[1].comeBack(server);
    await until('play to go on', () => ps.every(p => p.state && !p.state.resuming));

    assert.deepEqual(picture(ps), before);
    assert.equal(turnOf(ps).addr, actor);
    assert.ok(Date.now() - ps[0].state.turnStartedAt < 2000, 'a fresh turn clock');
    assert.ok(ps[0].state.players.find(p => p.addr !== ps[0].addr).hand.every(c => c === '??'), 'the other hand stays hidden');
    for (const c of ps.flatMap(p => p.me.hand)) assert.doesNotMatch(server.log, new RegExp(`\\b${c}\\b`), 'a card in the log');

    await playTo('showdown', ps);
    const over = await ps[0].got('HAND_OVER');
    assert.deepEqual(ps[0].state.community.slice(0, 3), before[0].board);
    assert.equal(over.handNonce, before[0].nonce);
    assert.equal(onTable(ps[0].state), total, 'no chip made or lost');
    await until('the next hand', () => ps[0].state.handNonce === before[0].nonce + 1 && ps[0].state.phase === 'preflop');
    assert.equal(onTable(ps[0].state), total);
  });
}
test('one player stays away: they are folded, the other wins, and their seat is freed', async () => {
  const { server, ps } = await setUp();
  await midHand(ps);
  const away = turnOf(ps), here = ps.find(p => p !== away), stack = here.me.chips, pot = here.state.pot;
  await server.stop('SIGKILL'); await server.start();
  await here.comeBack(server);
  await here.got('HAND_OVER');
  await until('the seat to be freed', () => here.state.players.length === 1);
  assert.equal(here.me.chips, stack + pot);
});
test('an all-in player who stays away still sees the hand out', async () => {
  const { server, ps } = await setUp({ players: 3 });
  const allIn = turnOf(ps); allIn.act('allin');
  await until('the all-in', () => ps.every(p => p.state.maxBet === 1000)); await sleep(110);
  await server.stop('SIGKILL'); await server.start();
  const rest = ps.filter(p => p !== allIn);
  for (const p of rest) await p.comeBack(server);
  await until('play to go on', () => rest.every(p => p.state && !p.state.resuming));
  turnOf(rest).act('call'); await sleep(150);
  await until('the last one', () => turnOf(rest)); turnOf(rest).act('fold');
  const over = await rest[0].got('HAND_OVER');
  assert.equal(over.wentToShowdown, true);
  assert.ok(over.results.some(r => r.addr === allIn.addr && r.cards.length === 2), 'their cards were in the showdown');
});
test('nobody comes back: the hand is called off and the bets go back', async () => {
  const { server, ps } = await setUp({ chainTable: true, table: 1, env: { SPONSOR_CASHOUT: 'false' } });
  await midHand(ps);
  await server.stop('SIGKILL'); await server.start();
  await until('the hand to be called off', async () => (await server.health()).tableStore.restored.handsVoided === 1);
  // Both had 1000 and nobody won anything, so both are owed 1000.
  for (const p of ps) { await until('the cashout', () => server.log.includes('nobody came back')); await sleep(200); await p.connect(server); assert.equal((await p.got('CASHOUT_SIG')).amount, 1000); }
});
test('a hand that was already decided is not dealt or paid again', async () => {
  const { server, ps } = await setUp({ env: { HAND_RESTART_DELAY_MS: 3000 } });
  await playTo('showdown', ps);
  const over = await ps[0].got('HAND_OVER'), stacks = ps[0].state.players.map(p => [p.addr, p.chips]);
  await until('the result to be noted', () => server.saved(9001).settledNonce === over.handNonce);
  await server.stop('SIGKILL'); await server.start();
  await Promise.all(ps.map(p => p.comeBack(server)));
  assert.deepEqual(ps[0].state.players.map(p => [p.addr, p.chips]), stacks);
  await until('the next hand', () => ps[0].state.phase === 'preflop');
  assert.equal(ps[0].state.handNonce, over.handNonce + 1);
  assert.ok(!ps[0].msgs.some(m => m.type === 'HAND_OVER'));

  // Same moment, but the stop came before the result went out: the very same
  // result is sent, and the stacks do not change.
  await playTo('showdown', ps);
  const second = await until('the second result', () => ps[0].msgs.find(m => m.type === 'HAND_OVER'));
  await until('it to be noted', () => server.saved(9001).settledNonce === second.handNonce);
  await server.stop('SIGKILL');
  server.edit(r => { if (r.k === 'table') r.t.settledNonce = second.handNonce - 1; });
  await server.start();
  await Promise.all(ps.map(p => p.comeBack(server)));
  const again = await ps[0].got('HAND_OVER');
  for (const k of ['winners', 'shares', 'pot', 'handNonce', 'payouts', 'results']) assert.deepEqual(again[k], second[k], k);
});

// A save that cannot be trusted

test('cut short: the table that was cut is lost, the other one plays on', async () => {
  const { server, ps } = await setUp();
  const others = [new Player(), new Player()];
  for (const [i, p] of others.entries()) { await p.connect(server); await p.sit(9002, i); }
  await until('cards at both tables', () => others.every(p => p.state?.phase === 'preflop'));
  const before = picture(ps);
  await server.stop('SIGKILL');
  const text = readFileSync(server.file, 'utf8');
  writeFileSync(server.file, text.slice(0, -200));
  await server.start();
  assert.match(server.log, /1 saved record\(s\) were damaged/);
  assert.equal(server.asides().length, 1, 'a copy is kept');
  for (const p of ps) await p.comeBack(server);
  await until('play to go on', () => ps.every(p => p.state && !p.state.resuming));
  assert.deepEqual(picture(ps), before);
  await others[0].connect(server); others[0].send('JOIN_TABLE', { tableId: '9002' });
  await others[0].got('SEAT_PICKER');
});
test('garbage: the server starts empty and still works', async () => {
  const { server, ps } = await setUp();
  await server.stop('SIGKILL');
  writeFileSync(server.file, 'garbage');
  await server.start();
  assert.match(server.log, /could not be used/);
  await ps[0].connect(server); ps[0].send('JOIN_TABLE', { tableId: '9001' });
  await ps[0].got('SEAT_PICKER');
});
test('an hour old: stacks come back, the hand is called off', async () => {
  const { server, ps } = await setUp();
  await midHand(ps);
  await server.stop('SIGKILL');
  server.edit(r => { if (r.k === 'header') r.savedAt -= 3_600_000; });
  await server.start({ TABLE_RECONNECT_MS: 20_000 });
  await ps[0].comeBack(server);
  assert.deepEqual([ps[0].state.phase, ps[0].state.pot, ...ps[0].state.players.map(p => p.chips)], ['waiting', 0, 1000, 1000]);
});
test('two days old: not used, a copy is kept', async () => {
  const { server, ps } = await setUp();
  await server.stop('SIGKILL');
  server.edit(r => { if (r.k === 'header') r.savedAt -= 2 * 86_400_000; });
  await server.start();
  assert.match(server.log, /too old/);
  assert.equal(server.asides().length, 1);
  await ps[0].connect(server); ps[0].send('JOIN_TABLE', { tableId: '9001' });
  await ps[0].got('SEAT_PICKER');
});
test('the operator key was changed: stacks come back, the hand is called off', async () => {
  const { server, ps } = await setUp();
  await midHand(ps);
  await server.stop('SIGKILL');
  await server.start({ OPERATOR_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey, TABLE_RECONNECT_MS: 20_000 });
  assert.match(server.log, /cards could not be opened/);
  ps[0].pass = null; // session passes end with the key too, so the wallet signs again
  await ps[0].comeBack(server);
  assert.deepEqual(ps[0].state.players.map(p => p.chips), [1000, 1000]);
});

// Tables with real deposits

test('winnings survive, and a cashout afterwards pays them exactly once', async () => {
  const { chain, server, ps } = await setUp({ chainTable: true, table: 1 });
  turnOf(ps).act('raise', 100);
  await until('the raise', () => ps.every(p => p.state.maxBet === 120)); await sleep(110);
  const loser = turnOf(ps), winner = ps.find(p => p !== loser); // the loser gives up the blind
  loser.act('fold');
  await until('the next hand', () => ps.every(p => p.state.handNonce === 1 && p.state.phase === 'preflop'));
  const stake = p => p.me.chips + p.state.players.find(x => x.addr === p.addr).bet;
  const won = stake(winner);
  assert.ok(won > 1000);
  await server.stop('SIGKILL'); await server.start();
  for (const p of ps) await p.comeBack(server);
  await until('play to go on', () => ps.every(p => p.state && !p.state.resuming));
  assert.equal(stake(winner), won, 'not reset to the deposit');
  assert.equal(stake(winner) + stake(loser), 2000);

  // End the hand, then the winner goes.
  await sleep(110);
  const quitter = turnOf(ps), stays = ps.find(p => p !== quitter);
  quitter.act('fold');
  await until('showdown', () => ps[0].state.phase === 'showdown');
  const amount = quitter.me.chips;
  quitter.send('LEAVE_TABLE', { tableId: '1' });
  await quitter.got('CASHOUT_CONFIRMED');
  assert.deepEqual(chain.paid, [[quitter.addr, amount]]);
  await server.stop('SIGKILL'); await server.start();
  await quitter.connect(server); await sleep(500);
  assert.ok(!quitter.msgs.some(m => m.type.startsWith('CASHOUT')), 'nothing is owed any more');
  await stays.comeBack(server);
  assert.deepEqual(stays.state.players.map(p => p.addr), [stays.addr]);
  assert.equal(chain.paid.length, 1);
});
test('stopped between leaving the seat and being paid: the cashout is still owed, once', async () => {
  const { chain, server, ps } = await setUp({ chainTable: true, table: 1 });
  let release; chain.hold = new Promise(r => { release = r; });
  const quitter = turnOf(ps), amount = quitter.me.chips;
  quitter.send('LEAVE_TABLE', { tableId: '1' });
  await until('the debt on disk', () => readFileSync(server.file, 'utf8').includes('"k":"cashout"'));
  await server.stop('SIGKILL');
  chain.hold = null; release();
  assert.equal(chain.paid.length, 0);
  assert.ok(!server.saved(1)?.players.some(p => p.addr === quitter.addr && p.chips > 0), 'seat and debt are never both there');

  await server.start();
  await quitter.connect(server);
  const owed = await quitter.got('CASHOUT_SIG');
  assert.equal(owed.amount, amount);
  chain.cashOut([1, quitter.addr, owed.amount, owed.nonce, owed.sig]);
  assert.throws(() => chain.cashOut([1, quitter.addr, owed.amount, owed.nonce, owed.sig]));
  await server.stop('SIGKILL'); await server.start();
  await quitter.connect(server); await sleep(500);
  assert.ok(!quitter.msgs.some(m => m.type.startsWith('CASHOUT')), 'paid is paid');
});
test('the escrow has moved on past the save: the table is not restored', async () => {
  const { chain, server, ps } = await setUp({ chainTable: true, table: 1 });
  await server.stop('SIGKILL');
  chain.tables.get('1').nonce = 9;
  await server.start();
  await until('the refusal', () => server.log.includes('settled later hands'));
  assert.equal(server.asides().length, 1);
  assert.equal(chain.paid.length, 0);
  await ps[0].connect(server); ps[0].send('JOIN_TABLE', { tableId: '1' });
  await ps[0].got('SEAT_PICKER');
});
test('the chain is unreachable at first: nobody plays until it has been asked', async () => {
  const { chain, server, ps } = await setUp({ chainTable: true, table: 1 });
  await midHand(ps);
  const before = picture(ps);
  await server.stop('SIGKILL');
  chain.down = true;
  await server.start();
  for (const p of ps) await p.comeBack(server);
  await sleep(500);
  assert.ok(ps.every(p => p.state.resuming), 'still waiting');
  ps[0].act('fold'); assert.match((await ps[0].got('ERROR')).error, /restarted/);
  chain.down = false;
  await until('play to go on', () => ps.every(p => !p.state.resuming), 20_000);
  assert.deepEqual(picture(ps), before);
});
test('chips from a server that did not check deposits never become real ones', async () => {
  const { chain, server } = await setUp({ chainTable: true, table: 1, env: { TESTNET_SKIP_CHAIN_VERIFY: 'true' } });
  await server.stop('SIGKILL');
  await server.start({ TESTNET_SKIP_CHAIN_VERIFY: 'false' });
  assert.match(server.log, /deposit checks were switched/);
  assert.equal(chain.paid.length, 0);
});

// What a deposit is worth: it becomes chips once, and those chips are paid out once

/** Send something and wait for the server's verdict on it. */
async function ask(p, type, payload) {
  const n = p.msgs.length;
  p.send(type, { tableId: '1', ...payload });
  const m = await until(`an answer to ${type}`, () => p.msgs.slice(n).find(x => ['ERROR', 'REBUY_OK', 'NEEDS_REBUY', 'GAME_STATE'].includes(x.type)));
  return m.type === 'ERROR' ? m.error : m.type;
}
/** All in every hand until somebody has nothing left. */
async function bustOne(ps) {
  await until('a bust', async () => {
    if (ps.some(p => p.msgs.some(m => m.type === 'NEEDS_REBUY'))) return true;
    const p = turnOf(ps);
    if (p?.me) { const s = p.state; p.act('allin'); await until('the action to land', () => p.state !== s); await sleep(110); }
    return false;
  }, 30_000);
  const loser = ps.find(p => p.msgs.some(m => m.type === 'NEEDS_REBUY'));
  return { loser, winner: ps.find(p => p !== loser) };
}

test('a busted player gets back in with what they paid for the rebuy, and only that', async () => {
  const { chain, server, ps } = await setUp({ chainTable: true, table: 1 });
  const { loser, winner } = await bustOne(ps);
  await until('the seat to be cleared', () => winner.state.players.length === 1);

  assert.match(await ask(loser, 'REBUY_CONFIRMED'), /not detected/);
  assert.equal(onTable(winner.state), 2000, 'no chips without a payment');

  // Nor after a restart, which reads the busted seat back from disk.
  await server.stop('SIGKILL'); await server.start();
  for (const p of ps) await p.comeBack(server);
  assert.match(await ask(loser, 'REBUY_CONFIRMED'), /not detected/);

  chain.rebuy(1, loser, 500);
  loser.send('REBUY_CONFIRMED', { tableId: '1' });
  loser.send('REBUY_CONFIRMED', { tableId: '1' });
  const ok = await loser.got('REBUY_OK');
  assert.deepEqual([ok.amount, ok.newStack], [500, 500]);
  await sleep(200);
  assert.equal(loser.msgs.filter(m => m.type === 'REBUY_OK').length, 1, 'one payment, one credit');
  assert.equal(onTable(winner.state), 2500);
});
test('a busted player whose table is no longer in memory is not dealt back in on the old deposit', async () => {
  const { server, ps } = await setUp({ chainTable: true, table: 1 });
  const { loser } = await bustOne(ps);
  await until('the seat to be saved as empty', () => server.saved(1)?.players.length === 1);
  await server.stop('SIGKILL');
  server.edit(r => { if (r.k === 'table') r.t.handNonce = -1; }); // refused at boot, so read from the escrow again
  await server.start();
  await loser.connect(server);
  assert.equal(await ask(loser, 'JOIN_TABLE', { seatIndex: 0 }), 'NEEDS_REBUY');
  assert.ok(!loser.me, 'not seated');
});
test('after cashing out, the same deposit cannot buy a second stack', async () => {
  const { chain, server, ps } = await setUp({ chainTable: true, table: 1, players: 3, env: { SPONSOR_CASHOUT: 'false' } });
  const [quitter, stays, other] = ps;
  quitter.send('LEAVE_TABLE', { tableId: '1' });
  const owed = await quitter.got('CASHOUT_SIG'); // signed, but nobody has sent it to the escrow yet
  await until('the next turn', () => turnOf([stays, other])); turnOf([stays, other]).act('fold');
  await until('the seat to be freed', () => stays.state.players.length === 2);
  for (const restart of [false, true]) {
    if (restart) { await server.stop('SIGKILL'); await server.start(); await quitter.connect(server); }
    assert.match(await ask(quitter, 'JOIN_TABLE', { seatIndex: 0 }), /cashed out/);
  }
  chain.cashOut([1, quitter.addr, owed.amount, owed.nonce, owed.sig]);
  assert.equal(chain.paidTo(quitter), owed.amount);
});
test('a pot is paid out once: what a player collects is the stack they left with', async () => {
  const { chain, ps } = await setUp({ chainTable: true, table: 1 });
  const loser = turnOf(ps), winner = ps.find(p => p !== loser);
  loser.act('fold');
  const over = await winner.got('HAND_OVER');
  assert.ok(over.payouts[winner.addr] > 0);
  // Collect on the hand itself if the server handed out the means to.
  if (over.sig) chain.settle([1, over.handNonce, over.pot, over.winners, over.shares, over.sig]);
  const stack = { [winner.addr]: winner.me.chips, [loser.addr]: loser.me.chips };
  assert.equal(stack[winner.addr] + stack[loser.addr], 2000);
  for (const p of [winner, loser]) {
    p.send('LEAVE_TABLE', { tableId: '1' });
    await until('the cashout', () => p.msgs.find(m => /^CASHOUT_(CONFIRMED|SIG)$/.test(m.type)));
  }
  assert.deepEqual(ps.map(p => chain.paidTo(p)), ps.map(p => stack[p.addr]), 'paid what they left with');
  assert.equal(chain.tables.get('1').pot, 0, 'everyone paid, nothing left over');
});

await runAll();
