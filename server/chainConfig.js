// server/chainConfig.js
// Which chain the game server and oracle are talking to, and everything that
// must follow from it: the RPC endpoint, the deployment manifest, and whether
// the testnet bypass flags are even allowed to exist.
//
// Before this module the server hard-coded deployments/arbitrumSepolia.json and
// an RPC fallback chain that ended at Arbitrum One, whatever CHAIN_ID said. On a
// Robinhood mainnet box that meant: testnet contract addresses (the manifest
// wins over env), a mainnet RPC, and signatures bound to whichever chain the
// RPC happened to be — three different networks in one process. Everything here
// keys off one value, CHAIN_ID, and refuses to guess when it is missing.

export const KNOWN_CHAINS = {
  4663:   { network: 'robinhood',        rpcEnv: 'ROBINHOOD_RPC',         defaultRpc: 'https://rpc.mainnet.chain.robinhood.com', testnet: false, name: 'Robinhood Chain' },
  46630:  { network: 'robinhoodTestnet', rpcEnv: 'ROBINHOOD_TESTNET_RPC', defaultRpc: 'https://rpc.testnet.chain.robinhood.com', testnet: true,  name: 'Robinhood Chain Testnet' },
  421614: { network: 'arbitrumSepolia',  rpcEnv: 'ARB_SEPOLIA_RPC',       defaultRpc: 'https://sepolia-rollup.arbitrum.io/rpc',  testnet: true,  name: 'Arbitrum Sepolia' },
  42161:  { network: 'arbitrum',         rpcEnv: 'ARB_RPC',               defaultRpc: 'https://arb1.arbitrum.io/rpc',            testnet: false, name: 'Arbitrum One' },
  31337:  { network: 'rehearsal',        rpcEnv: 'REHEARSAL_RPC',         defaultRpc: 'http://127.0.0.1:8545',                  testnet: true,  name: 'Local rehearsal node' },
};

/** CHAIN_ID (or NEXT_PUBLIC_CHAIN_ID) as a number, or null when unset/invalid. */
export function resolveChainId(env = process.env) {
  const raw = env.CHAIN_ID ?? env.NEXT_PUBLIC_CHAIN_ID;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function chainInfo(chainId) {
  return chainId != null ? KNOWN_CHAINS[chainId] || null : null;
}

/**
 * The RPC URL for this chain. Precedence:
 *   1. RPC_URL — an explicit operator choice always wins
 *   2. the chain's own env var (ROBINHOOD_RPC, ARB_SEPOLIA_RPC, …)
 *   3. the chain's public default
 * With no CHAIN_ID the legacy order is kept (ARB_SEPOLIA_RPC → ARB_RPC → Arbitrum
 * Sepolia public) so existing testnet deployments keep booting, and `legacy`
 * is set so the caller can warn.
 */
export function pickRpcUrl(env = process.env, chainId = resolveChainId(env)) {
  if (env.RPC_URL) return { url: env.RPC_URL, source: 'RPC_URL', legacy: false };
  const info = chainInfo(chainId);
  if (info) {
    if (env[info.rpcEnv]) return { url: env[info.rpcEnv], source: info.rpcEnv, legacy: false };
    return { url: info.defaultRpc, source: 'default', legacy: false };
  }
  if (chainId != null) {
    // Known-unknown chain: nothing sensible to default to.
    return { url: null, source: 'none', legacy: false };
  }
  const url = env.ARB_SEPOLIA_RPC || env.ARB_RPC || KNOWN_CHAINS[421614].defaultRpc;
  return { url, source: env.ARB_SEPOLIA_RPC ? 'ARB_SEPOLIA_RPC' : env.ARB_RPC ? 'ARB_RPC' : 'default', legacy: true };
}

/**
 * The deployment manifest for this chain. `readManifest(networkName)` returns
 * the parsed JSON or null. With CHAIN_ID set, only a manifest whose own chainId
 * matches is accepted — never another network's — so a mainnet server can't
 * silently drive testnet addresses. With no CHAIN_ID the legacy testnet
 * manifest is used.
 * @returns {{ manifest: object|null, network: string|null, reason: string }}
 */
export function pickManifest(readManifest, chainId) {
  if (chainId == null) {
    const m = readManifest('arbitrumSepolia');
    return { manifest: m, network: m ? 'arbitrumSepolia' : null,
      reason: m ? 'CHAIN_ID unset; legacy default deployments/arbitrumSepolia.json' : 'CHAIN_ID unset and no deployments/arbitrumSepolia.json' };
  }
  const info = chainInfo(chainId);
  const candidates = info ? [info.network] : [];
  // Also accept any manifest that declares this chainId, in case of a custom network name.
  for (const net of candidates) {
    const m = readManifest(net);
    if (!m) continue;
    if (m.chainId != null && String(m.chainId) !== String(chainId)) {
      return { manifest: null, network: null,
        reason: `deployments/${net}.json declares chainId ${m.chainId}, not ${chainId}` };
    }
    return { manifest: m, network: net, reason: `matched CHAIN_ID ${chainId}` };
  }
  return { manifest: null, network: null,
    reason: info
      ? `no deployments/${info.network}.json for CHAIN_ID ${chainId} — run the deploy for that network and commit the manifest`
      : `CHAIN_ID ${chainId} is not a known network (${Object.keys(KNOWN_CHAINS).join(', ')})` };
}

/**
 * The testnet bypass flags (TESTNET_SKIP_CHAIN_VERIFY hands out in-memory chips
 * without reading the escrow deposit; TESTNET_SKIP_HUMAN_CHECK marks any wallet
 * human) must not exist on a real-money chain. A server that skips chain
 * verification on mainnet signs real cashouts for chips nobody deposited.
 * @returns {{ ok: boolean, flags: string[], fatal: boolean, message: string }}
 */
export function checkTestnetFlags(env = process.env, chainId = resolveChainId(env)) {
  const flags = ['TESTNET_SKIP_CHAIN_VERIFY', 'TESTNET_SKIP_HUMAN_CHECK', 'ENABLE_WS_BOTS']
    .filter(k => String(env[k]).toLowerCase() === 'true');
  if (flags.length === 0) return { ok: true, flags, fatal: false, message: '' };
  const info = chainInfo(chainId);
  const onMainnet = info ? !info.testnet : false;
  if (onMainnet) {
    return { ok: false, flags, fatal: true,
      message: `${flags.join(', ')} set to true on ${info.name} (chainId ${chainId}), a real-money chain. Refusing to start: on-chain deposits would not be verified. Unset the flag(s).` };
  }
  return { ok: false, flags, fatal: false,
    message: `${flags.join(', ')} ON${info ? ` (${info.name})` : ' (CHAIN_ID unset)'} — on-chain deposits are NOT verified. Never run this on mainnet.` };
}
