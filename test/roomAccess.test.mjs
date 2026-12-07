/**
 * roomAccess unit tests — pure Node.js. Run: node test/roomAccess.test.mjs
 * Fail-closed access decisions and caching for NFT-gated private rooms.
 */
import { createRoomAccess } from '../server/roomAccess.js';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else      { failed++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
const silent = { log: () => {}, error: () => {} };
const GATE = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const ALICE = '0xAAAA000000000000000000000000000000000001';

function rig({ tableRooms = {}, rooms = {}, canSitImpl, tableRoomThrows = false, getRoomThrows = false, registry = true } = {}) {
  const calls = { tableRoom: 0, getRoom: 0, canSit: 0 };
  let t = 1_000_000;
  const escrow = {
    async tableRoom(id) { calls.tableRoom++; if (tableRoomThrows) throw new Error('rpc down'); return BigInt(tableRooms[String(id)] ?? 0); },
  };
  const reg = registry ? {
    async getRoom(id) { calls.getRoom++; if (getRoomThrows) throw new Error('rpc down'); return rooms[String(id)]; },
    async canSit(id, addr) { calls.canSit++; return canSitImpl(String(id), addr); },
  } : null;
  const access = createRoomAccess({ escrow, registry: reg, log: silent, cacheMs: 1000, now: () => t,
    nftMeta: async (g) => g === GATE ? { name: 'CannaCats', symbol: 'CCATS' } : null });
  return { access, calls, advance: (ms) => { t += ms; } };
}

console.log('\n── roomForTable ──');
{
  const { access } = rig({ tableRooms: { '7': 0 } });
  check('open table (roomId 0) → null', (await access.roomForTable(7)) === null);
}
{
  const { access } = rig({ tableRooms: { '7': 3 }, rooms: { '3': { name: 'Cat Lounge', nftGate: GATE, lessee: ALICE, leaseExpiry: 99 } } });
  const r = await access.roomForTable(7);
  check('roomed table resolves id/name/gate', r.roomId === '3' && r.name === 'Cat Lounge' && r.nftGate === GATE);
  check('gate collection metadata attached', r.collection?.name === 'CannaCats' && r.collection?.symbol === 'CCATS');
  const pub = access.publicRoom(r);
  check('publicRoom hides lessee/expiry, keeps display fields',
    pub.roomId === '3' && pub.nftGate === GATE && pub.collection.symbol === 'CCATS' && !('lessee' in pub) && !('leaseExpiry' in pub));
}
{
  const { access } = rig({ tableRooms: { '7': 3 }, rooms: { '3': { name: 'Open Club', nftGate: ZERO, lessee: ALICE, leaseExpiry: 99 } } });
  const r = await access.roomForTable(7);
  check('ungated room → nftGate null, no collection', r.nftGate === null && r.collection === null);
}
{
  const { access } = rig({ tableRooms: { '7': 3 }, tableRoomThrows: true });
  check('tableRoom RPC error → null (chain still enforces)', (await access.roomForTable(7)) === null);
}
{
  const { access } = rig({ tableRooms: { '7': 3 }, getRoomThrows: true });
  const r = await access.roomForTable(7);
  check('getRoom RPC error → still roomed (unresolved) so JOIN checks canSit', r?.roomId === '3' && r.unresolved === true);
}
{
  const { access } = rig({ tableRooms: { '7': 3 }, registry: false });
  check('no registry configured → null', (await access.roomForTable(7)) === null);
}
{
  // Array-style struct (ethers Result without named keys)
  const arr = [3n, ALICE, 'Tuple Room', GATE, 0n, 0n, 6, 0, true, 123n];
  const { access } = rig({ tableRooms: { '7': 3 }, rooms: { '3': arr } });
  const r = await access.roomForTable(7);
  check('positional Room tuple decoded', r.name === 'Tuple Room' && r.nftGate === GATE && r.leaseExpiry === 123);
}

console.log('\n── canSit ──');
{
  const holders = new Set([ALICE.toLowerCase()]);
  const { access, calls, advance } = rig({ canSitImpl: (_id, a) => holders.has(a.toLowerCase()) });
  check('holder allowed', (await access.canSit(3, ALICE)) === true);
  check('non-holder denied', (await access.canSit(3, '0xBBBB000000000000000000000000000000000002')) === false);
  const before = calls.canSit;
  await access.canSit(3, ALICE.toLowerCase());
  check('cached (case-insensitive key) — no second RPC', calls.canSit === before);
  holders.delete(ALICE.toLowerCase());
  check('stale allow served inside cache window', (await access.canSit(3, ALICE)) === true);
  advance(1001);
  check('expired cache re-reads chain → now denied', (await access.canSit(3, ALICE)) === false);
  access.forget(3, ALICE);
  holders.add(ALICE.toLowerCase());
  check('forget() drops the verdict', (await access.canSit(3, ALICE)) === true);
}
{
  let fail = false;
  const { access } = rig({ canSitImpl: () => { if (fail) throw new Error('rpc down'); return true; } });
  check('allowed before error', (await access.canSit(3, ALICE)) === true);
  fail = true; access.forget(3, ALICE);
  check('RPC error → denied (fail closed)', (await access.canSit(3, ALICE)) === false);
  fail = false;
  check('after error, next call re-reads chain (no cached denial)', (await access.canSit(3, ALICE)) === true);
}
{
  const { access } = rig({ registry: false });
  check('no registry → denied', (await access.canSit(3, ALICE)) === false);
}

console.log('\n── denialMessage ──');
{
  const { access } = rig({});
  const gated = { roomId: '3', name: 'Cat Lounge', nftGate: GATE, leaseExpiry: 2_000, collection: { name: 'CannaCats', symbol: 'CCATS' } };
  const m = access.denialMessage(gated);
  check('names room and collection', m.includes('"Cat Lounge"') && m.includes('CannaCats (CCATS)'));
  const noMeta = access.denialMessage({ ...gated, collection: null });
  check('falls back to short gate address', noMeta.includes('0x1111…1111'));
  const expired = access.denialMessage({ ...gated, leaseExpiry: 1 });
  check('expired lease explained first', expired.includes('expired'));
  const sameName = access.denialMessage({ ...gated, collection: { name: 'CCATS', symbol: 'ccats' } });
  check('identical name/symbol not repeated', !sameName.includes('(ccats)') && sameName.includes('CCATS'));
  check('null room has a generic message', access.denialMessage(null).includes('private room'));
  check('publicRoom(null) → null', access.publicRoom(null) === null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
