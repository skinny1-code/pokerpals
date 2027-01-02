// The app may only ever ask a wallet to approve its own test token, on a test
// network, to one of its own contracts. Run: node test/approvalGuard.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalRefusal, TESTNET_CHAIN_IDS } from '../src/lib/approvalGuard.js';

const TOKEN = '0x3d352D774094c9e161E8e92fCcF63DacBa45A162', ESCROW = '0x3CACF9dcA501503761505cb3F1123c387a567d65';
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', NFT = '0x1F28c011737634B58D110E9883731148405df13a', STRANGER = '0x000000000000000000000000000000000000dEaD';
const ok = { token: TOKEN, spender: ESCROW, amount: 1000n * 10n ** 18n, chainId: 421614, testToken: TOKEN, spenders: [ESCROW] };
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

test('the test token, on a test network, to the game’s own contract, is allowed', () => {
  assert.equal(approvalRefusal(ok), null);
  assert.equal(approvalRefusal({ ...ok, token: TOKEN.toLowerCase(), spender: ESCROW.toUpperCase().replace('0X', '0x') }), null);
  for (const chainId of TESTNET_CHAIN_IDS) assert.equal(approvalRefusal({ ...ok, chainId }), null);
});
test('any other coin or NFT contract is refused', () => {
  for (const token of [USDC, NFT, STRANGER, '', undefined, null]) assert.match(approvalRefusal({ ...ok, token }), /only asks approval for its own test token/);
});
test('nothing is approved when the test token is not configured', () => {
  for (const testToken of [undefined, '', null]) assert.match(approvalRefusal({ ...ok, testToken, token: testToken }), /not configured/);
});
test('real-money networks are refused', () => {
  for (const chainId of [1, 42161, 4663, 8453, undefined]) assert.match(approvalRefusal({ ...ok, chainId }), /test network/);
});
test('only the game’s own contracts can be the spender', () => {
  for (const spender of [STRANGER, '', undefined]) assert.match(approvalRefusal({ ...ok, spender }), /own contracts/);
  assert.match(approvalRefusal({ ...ok, spenders: [] }), /own contracts/);
});
test('the amount is exact and never unlimited', () => {
  for (const amount of [0n, -1n, 5, '5', undefined]) assert.match(approvalRefusal({ ...ok, amount }), /exact amount/);
  for (const amount of [2n ** 256n - 1n, 2n ** 128n]) assert.match(approvalRefusal({ ...ok, amount }), /Unlimited/);
});
test('no approval is sent from anywhere but approveTestToken', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src'), found = [];
  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const at = path.join(dir, e.name); if (e.isDirectory()) walk(at); else if (/\.(js|jsx|mjs|ts|tsx)$/.test(e.name)) found.push(at); } };
  walk(root);
  const sends = /functionName:\s*["'`](approve|setApprovalForAll|increaseAllowance|permit)["'`]|eth_signTypedData|signTypedData/;
  const hits = found.filter((f) => sends.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(root, f));
  assert.deepEqual(hits, ['hooks/wallet/core.js']);
  const core = fs.readFileSync(path.join(root, 'hooks/wallet/core.js'), 'utf8');
  assert.equal(core.match(/functionName:\s*["']approve["']/g).length, 1);
  assert.match(core, /if \(refusal\) throw new Error\(refusal\);\s*return writeContractAsync\(\{\s*address: SALOON,/);
});
console.log(`# pass ${passed}`);
