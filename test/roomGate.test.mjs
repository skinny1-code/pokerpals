/**
 * roomGate unit tests — pure Node.js. Run: node test/roomGate.test.mjs
 * The words a player sees about an NFT-gated room, and the lease-form guard.
 */
import {
  ZERO_ADDR, isGated, collectionLabel, describeGate, validateGateProbe, tablesInRoom, roomBuyInError,
} from '../src/lib/roomGate.js';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else      { failed++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
const GATE = '0x1111111111111111111111111111111111111111';

console.log('\n── isGated / collectionLabel ──');
check('zero address is not a gate', !isGated(ZERO_ADDR));
check('null/undefined is not a gate', !isGated(null) && !isGated(undefined) && !isGated(''));
check('any other address is a gate', isGated(GATE));
check('label name (symbol)', collectionLabel({ name: 'CannaCats', symbol: 'CCATS' }) === 'CannaCats (CCATS)');
check('label collapses identical name/symbol', collectionLabel({ name: 'CCATS', symbol: 'ccats' }) === 'CCATS');
check('label symbol only', collectionLabel({ symbol: 'CCATS' }) === 'CCATS');
check('label falls back to short address', collectionLabel({ gate: GATE }) === 'collection 0x1111…1111');
check('label with nothing', collectionLabel({}) === 'this collection');

console.log('\n── describeGate ──');
{
  const d = describeGate({ gate: ZERO_ADDR, connected: true, balance: 0n });
  check('open room: canSit true regardless of balance', d.gated === false && d.status === 'open' && d.canSit === true);
}
{
  const d = describeGate({ gate: GATE, name: 'CannaCats', symbol: 'CCATS', connected: false });
  check('disconnected: canSit unknown, asks to connect', d.status === 'disconnected' && d.canSit === null && /connect/i.test(d.hint));
}
{
  const d = describeGate({ gate: GATE, connected: true, loading: true });
  check('loading: canSit unknown', d.status === 'loading' && d.canSit === null);
}
{
  const d = describeGate({ gate: GATE, connected: true, balance: null });
  check('balance unreadable: unknown, not denied', d.status === 'unknown' && d.canSit === null);
}
{
  const d = describeGate({ gate: GATE, name: 'CannaCats', symbol: 'CCATS', connected: true, balance: 2n });
  check('holder (bigint)', d.status === 'holder' && d.canSit === true && d.hint.includes('You hold 2 CannaCats (CCATS)'));
}
{
  const d = describeGate({ gate: GATE, connected: true, balance: 1 });
  check('holder (number)', d.status === 'holder' && d.canSit === true);
}
{
  const d = describeGate({ gate: GATE, name: 'CannaCats', connected: true, balance: 0n });
  check('non-holder: denied with the collection named', d.status === 'not-holder' && d.canSit === false && d.hint.includes('CannaCats') && /refused/.test(d.hint));
}
{
  const d = describeGate({ gate: GATE, connected: true, balance: -3 });
  check('negative/garbage balance treated as none', d.status === 'not-holder');
}

console.log('\n── validateGateProbe ──');
{
  const v = validateGateProbe({ input: '', validAddress: false });
  check('blank input is fine (open room)', v.ok && v.level === 'none');
  const z = validateGateProbe({ input: ZERO_ADDR, validAddress: true });
  check('zero address is fine (open room)', z.ok && z.level === 'none');
}
{
  const v = validateGateProbe({ input: 'hello', validAddress: false });
  check('malformed address blocks', !v.ok && v.level === 'error' && /valid address/.test(v.message));
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, loading: true });
  check('still probing blocks submit (warn)', !v.ok && v.level === 'warn');
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, hasCode: false });
  check('no code → error, submit blocked', !v.ok && v.level === 'error' && /No contract/.test(v.message));
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, hasCode: true, balanceOk: false });
  check('no balanceOf → error (not an NFT collection)', !v.ok && /balanceOf/.test(v.message));
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, hasCode: null, balanceOk: null });
  check('probe unavailable → warn, blocked', !v.ok && v.level === 'warn');
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, hasCode: true, balanceOk: true });
  check('ERC-721 without name/symbol → ok with warning', v.ok && v.level === 'warn' && /no name or symbol/.test(v.message));
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, hasCode: true, balanceOk: true, name: 'CannaCats', symbol: 'CCATS' });
  check('verified collection → ok', v.ok && v.level === 'ok' && v.message.includes('CannaCats (CCATS)'));
}
{
  const v = validateGateProbe({ input: GATE, validAddress: true, hasCode: null, balanceOk: true, name: 'CannaCats' });
  check('balanceOf success alone is enough proof of code', v.ok && v.level === 'ok');
}

console.log('\n── tablesInRoom ──');
{
  const tables = [
    { id: '1', room: null },
    { id: '2', room: { roomId: '3' } },
    { id: '3', room: { roomId: 3 } },
    { id: '4', room: { roomId: '4' } },
    { id: '5' },
    null,
  ];
  check('matches string and numeric roomId', tablesInRoom(tables, 3).map(t => t.id).join() === '2,3');
  check('roomId 0 / undefined → nothing', tablesInRoom(tables, 0).length === 0 && tablesInRoom(tables).length === 0);
  check('tolerates null list', tablesInRoom(null, 3).length === 0);
}

console.log('\n── roomBuyInError ──');
check('ok within room limits', roomBuyInError({ buyIn: 2000, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 5000 }) === null);
check('below 10× BB', /10×/.test(roomBuyInError({ buyIn: 150, bigBlind: 20 })));
check('below room minimum', /at least 1000/.test(roomBuyInError({ buyIn: 500, bigBlind: 20, minBuyIn: 1000 })));
check('above room maximum', /caps.*5000/.test(roomBuyInError({ buyIn: 6000, bigBlind: 20, maxBuyIn: 5000 })));
check('zero limits mean unset', roomBuyInError({ buyIn: 1_000_000, bigBlind: 20, minBuyIn: 0, maxBuyIn: 0 }) === null);
check('garbage input', roomBuyInError({ buyIn: 'x', bigBlind: 20 }) !== null && roomBuyInError({ buyIn: 200, bigBlind: 0 }) !== null);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
