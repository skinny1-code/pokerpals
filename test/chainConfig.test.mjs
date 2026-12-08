/**
 * chainConfig unit tests — pure Node.js. Run: node test/chainConfig.test.mjs
 * One CHAIN_ID decides RPC, manifest and whether testnet bypasses may exist.
 */
import { resolveChainId, pickRpcUrl, pickManifest, checkTestnetFlags, KNOWN_CHAINS } from '../server/chainConfig.js';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else      { failed++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

console.log('\n── resolveChainId ──');
check('CHAIN_ID wins', resolveChainId({ CHAIN_ID: '4663', NEXT_PUBLIC_CHAIN_ID: '421614' }) === 4663);
check('falls back to NEXT_PUBLIC_CHAIN_ID', resolveChainId({ NEXT_PUBLIC_CHAIN_ID: '421614' }) === 421614);
check('unset → null', resolveChainId({}) === null && resolveChainId({ CHAIN_ID: '' }) === null);
check('garbage → null', resolveChainId({ CHAIN_ID: 'mainnet' }) === null && resolveChainId({ CHAIN_ID: '0' }) === null);

console.log('\n── pickRpcUrl ──');
{
  const r = pickRpcUrl({ CHAIN_ID: '4663' });
  check('Robinhood mainnet default RPC', r.url === KNOWN_CHAINS[4663].defaultRpc && r.source === 'default' && !r.legacy);
}
{
  const r = pickRpcUrl({ CHAIN_ID: '4663', ROBINHOOD_RPC: 'https://rh.example', ARB_SEPOLIA_RPC: 'https://sep.example' });
  check('chain-specific env beats other chains\' vars', r.url === 'https://rh.example' && r.source === 'ROBINHOOD_RPC');
}
{
  const r = pickRpcUrl({ CHAIN_ID: '4663', ROBINHOOD_RPC: 'https://rh.example', RPC_URL: 'https://explicit.example' });
  check('RPC_URL is the explicit override', r.url === 'https://explicit.example' && r.source === 'RPC_URL');
}
{
  const r = pickRpcUrl({ CHAIN_ID: '421614', ARB_SEPOLIA_RPC: 'https://sep.example' });
  check('Sepolia uses ARB_SEPOLIA_RPC', r.url === 'https://sep.example');
}
{
  const r = pickRpcUrl({ ARB_SEPOLIA_RPC: 'https://sep.example', ARB_RPC: 'https://one.example' });
  check('no CHAIN_ID → legacy order, flagged legacy', r.url === 'https://sep.example' && r.legacy === true);
  const r2 = pickRpcUrl({});
  check('no CHAIN_ID, no vars → Sepolia public (not Arbitrum One)', r2.url === KNOWN_CHAINS[421614].defaultRpc && r2.legacy);
}
{
  const r = pickRpcUrl({ CHAIN_ID: '999999' });
  check('unknown chain → no URL rather than a wrong one', r.url === null && r.source === 'none');
}

console.log('\n── pickManifest ──');
const files = {
  arbitrumSepolia: { network: 'arbitrumSepolia', chainId: '421614', contracts: { PokerEscrow: '0xSEP' } },
  robinhood:       { network: 'robinhood',       chainId: '4663',   contracts: { PokerEscrow: '0xRH' } },
};
const read = (name) => files[name] || null;
{
  const r = pickManifest(read, 4663);
  check('mainnet picks robinhood manifest', r.manifest?.contracts.PokerEscrow === '0xRH' && r.network === 'robinhood');
}
{
  const r = pickManifest(read, 421614);
  check('sepolia picks sepolia manifest', r.manifest?.contracts.PokerEscrow === '0xSEP');
}
{
  const onlySep = (name) => name === 'arbitrumSepolia' ? files.arbitrumSepolia : null;
  const r = pickManifest(onlySep, 4663);
  check('mainnet with only a testnet manifest → NONE (never another chain\'s addresses)',
    r.manifest === null && /no deployments\/robinhood\.json/.test(r.reason));
}
{
  const lying = (name) => name === 'robinhood' ? { chainId: '421614', contracts: {} } : null;
  const r = pickManifest(lying, 4663);
  check('manifest whose own chainId disagrees is rejected', r.manifest === null && /declares chainId 421614/.test(r.reason));
}
{
  const r = pickManifest(read, null);
  check('no CHAIN_ID → legacy sepolia manifest', r.manifest?.contracts.PokerEscrow === '0xSEP' && /legacy/.test(r.reason));
}
{
  const r = pickManifest(read, 999999);
  check('unknown chain → none, names known chains', r.manifest === null && /not a known network/.test(r.reason));
}
{
  const r = pickManifest(() => null, null);
  check('nothing on disk, no CHAIN_ID → null manifest', r.manifest === null && r.network === null);
}

console.log('\n── checkTestnetFlags ──');
check('no flags → ok', checkTestnetFlags({ CHAIN_ID: '4663' }).ok === true);
{
  const r = checkTestnetFlags({ CHAIN_ID: '4663', TESTNET_SKIP_CHAIN_VERIFY: 'true' });
  check('skip-chain-verify on Robinhood mainnet → FATAL', r.ok === false && r.fatal === true && /Refusing to start/.test(r.message));
}
{
  const r = checkTestnetFlags({ CHAIN_ID: '42161', TESTNET_SKIP_HUMAN_CHECK: 'true' });
  check('skip-human-check on Arbitrum One → FATAL', r.fatal === true);
}
{
  const r = checkTestnetFlags({ CHAIN_ID: '4663', ENABLE_WS_BOTS: 'true' });
  check('bots on real-money tables on mainnet → FATAL', r.fatal === true && r.flags.includes('ENABLE_WS_BOTS'));
}
{
  const r = checkTestnetFlags({ CHAIN_ID: '421614', TESTNET_SKIP_CHAIN_VERIFY: 'true', TESTNET_SKIP_HUMAN_CHECK: 'true' });
  check('on a testnet → warn, not fatal', r.ok === false && r.fatal === false && r.flags.length === 2);
}
{
  const r = checkTestnetFlags({ TESTNET_SKIP_CHAIN_VERIFY: 'true' });
  check('CHAIN_ID unset → warn only (cannot prove mainnet)', r.fatal === false && /CHAIN_ID unset/.test(r.message));
}
check('"TRUE"/"True" count as true', checkTestnetFlags({ CHAIN_ID: '4663', TESTNET_SKIP_CHAIN_VERIFY: 'TRUE' }).fatal === true);
check('"false"/"1"/unset do not', checkTestnetFlags({ CHAIN_ID: '4663', TESTNET_SKIP_CHAIN_VERIFY: 'false', TESTNET_SKIP_HUMAN_CHECK: '1' }).ok === true);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
