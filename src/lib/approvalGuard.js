// The one rule for token approvals in this app: a wallet is only ever asked to
// approve the game's own test token, on a test network, to one of the game's own
// contracts, for a stated amount. No other coin and no NFT. Every approval the
// app sends goes through approveTestToken() in src/hooks/wallet/core.js, which
// asks this file first. Kept free of wagmi/React so the tests can import it.

// Arbitrum Sepolia and Robinhood Chain Testnet.
export const TESTNET_CHAIN_IDS = [421614, 46630];

// An approval at or above this is "unlimited" in practice. The app only ever
// needs the amount of the action in hand.
const UNLIMITED_FROM = 2n ** 128n;

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// Returns null when the approval may be requested, or the reason it may not.
export function approvalRefusal({ token, spender, amount, chainId, testToken, spenders = [] }) {
  if (!testToken) return 'The test token address is not configured, so no approval can be requested.';
  if (!same(token, testToken)) return 'Pocket Poker only asks approval for its own test token. It never asks for any other coin or any NFT.';
  if (!TESTNET_CHAIN_IDS.includes(Number(chainId))) return 'Approvals are only requested on the test network.';
  if (!spender || !spenders.some((s) => same(s, spender))) return 'Approvals are only given to the game’s own contracts.';
  if (typeof amount !== 'bigint' || amount <= 0n) return 'An approval needs an exact amount.';
  if (amount >= UNLIMITED_FROM) return 'Unlimited approvals are never requested.';
  return null;
}
