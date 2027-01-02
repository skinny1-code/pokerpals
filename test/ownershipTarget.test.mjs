/**
 * ownershipTarget unit tests — pure Node.js. Run: node test/ownershipTarget.test.mjs
 * The handover is irreversible, so every refusal path is pinned down here.
 */
import { ethers } from 'ethers';
import { validateTarget, REAL_MONEY_CHAIN_IDS } from '../scripts/ownershipTarget.js';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else      { failed++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
function refuses(name, args, pattern) {
  try { validateTarget(args); check(name, false, 'did not throw'); }
  catch (e) { check(name, pattern.test(e.message), e.message); }
}

const deployer = ethers.Wallet.createRandom();
const fresh    = ethers.Wallet.createRandom();
const other    = ethers.Wallet.createRandom();
const SAFE     = ethers.Wallet.createRandom().address;
const base = { signerAddress: deployer.address, chainId: 421614, allowEoa: false };

console.log('\n── contract targets ──');
{
  const r = validateTarget({ ...base, target: SAFE, code: '0x6080' });
  check('contract accepted without any flag', r.kind === 'contract' && r.address === SAFE);
}
{
  const r = validateTarget({ ...base, chainId: 4663, target: SAFE.toLowerCase(), code: '0x6080' });
  check('contract accepted on mainnet, lowercase normalised', r.address === SAFE);
}
refuses('zero address', { ...base, target: ethers.ZeroAddress, code: '0x' }, /zero address/);
refuses('self-transfer', { ...base, target: deployer.address, code: '0x' }, /current deployer/);
{
  // Flip the case of every hex letter: still the same address, but a wrong
  // EIP-55 checksum — exactly what a hand-edited address looks like.
  const flipped = '0x' + SAFE.slice(2).replace(/[a-fA-F]/g, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
  refuses('bad checksum', { ...base, target: flipped, code: '0x6080' }, /checksum|invalid/i);
}
{
  const { KNOWN_CHAINS } = await import('../server/chainConfig.js');
  const realMoney = Object.entries(KNOWN_CHAINS).filter(([, c]) => !c.testnet).map(([id]) => Number(id)).sort((a, b) => a - b);
  check('real-money list matches server/chainConfig.js', JSON.stringify(realMoney) === JSON.stringify([...REAL_MONEY_CHAIN_IDS].sort((a, b) => a - b)), JSON.stringify(realMoney));
}

console.log('\n── EOA targets ──');
refuses('EOA without --allow-eoa', { ...base, target: fresh.address, code: '0x' }, /no contract code.*--allow-eoa/s);
refuses('EOA with flag but no key', { ...base, allowEoa: true, target: fresh.address, code: '0x' }, /needs NEW_OWNER_KEY/);
refuses('EOA with someone else\'s key', { ...base, allowEoa: true, target: fresh.address, code: '0x', newOwnerKey: other.privateKey }, /controls .* not /);
refuses('EOA with garbage key', { ...base, allowEoa: true, target: fresh.address, code: '0x', newOwnerKey: 'nope' }, /not a valid private key/);
for (const id of REAL_MONEY_CHAIN_IDS) {
  refuses(`EOA refused on real-money chain ${id}`, { ...base, chainId: id, allowEoa: true, target: fresh.address, code: '0x', newOwnerKey: fresh.privateKey }, /refused on chain/);
}
{
  const r = validateTarget({ ...base, allowEoa: true, target: fresh.address.toLowerCase(), code: '0x', newOwnerKey: fresh.privateKey });
  check('EOA accepted on testnet with matching key', r.kind === 'eoa' && r.address === fresh.address);
}
check('Robinhood + Arbitrum One are the real-money set', REAL_MONEY_CHAIN_IDS.has(4663) && REAL_MONEY_CHAIN_IDS.has(42161) && !REAL_MONEY_CHAIN_IDS.has(421614));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
