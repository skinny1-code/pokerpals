// scripts/ownershipTarget.js — decide whether an ownership-handover target is
// safe to send to. Pure (no RPC): the caller passes in the target's bytecode.
//
// Ownable v5's transferOwnership is one-step and irreversible, so a wrong
// address loses every contract. Two kinds of target are accepted:
//
//   1. A contract (a Gnosis Safe). A typo almost never lands on deployed code.
//   2. A plain wallet (EOA), only with --allow-eoa, only off real-money chains,
//      and only when NEW_OWNER_KEY is given and derives exactly that address.
//      Holding the key is proof the address is not a typo and that someone can
//      still sign for it afterwards. This exists to rotate a testnet deployer
//      key; mainnet ownership goes to a Safe.

import { ethers } from "ethers";

// Chains where real money sits behind the contracts. Must stay in step with
// KNOWN_CHAINS (testnet: false) in server/chainConfig.js — a test checks it.
export const REAL_MONEY_CHAIN_IDS = new Set([4663, 42161]);

/**
 * @param {object} p
 * @param {string} p.target         address the user typed
 * @param {string} p.signerAddress  current owner (the deployer)
 * @param {string} p.code           eth_getCode(target)
 * @param {number} p.chainId        manifest chainId
 * @param {boolean} p.allowEoa      --allow-eoa was passed
 * @param {string} [p.newOwnerKey]  NEW_OWNER_KEY env value
 * @returns {{ address: string, kind: "contract"|"eoa" }}  throws on refusal
 */
export function validateTarget({ target, signerAddress, code, chainId, allowEoa, newOwnerKey }) {
  const address = ethers.getAddress(target); // throws on a bad checksum
  if (address === ethers.ZeroAddress) throw new Error("Refusing to transfer to the zero address");
  if (address === ethers.getAddress(signerAddress)) {
    throw new Error("Target is the current deployer — nothing to do");
  }

  if (code && code !== "0x") return { address, kind: "contract" };

  if (!allowEoa) {
    throw new Error(
      `${address} has no contract code. A Gnosis Safe is a contract; an EOA here ` +
      `usually means a typo, and Ownable's handover cannot be undone. To rotate a ` +
      `testnet deployer to a new wallet, pass --allow-eoa with NEW_OWNER_KEY set.`
    );
  }
  if (REAL_MONEY_CHAIN_IDS.has(Number(chainId))) {
    throw new Error(
      `--allow-eoa is refused on chain ${chainId}: real-money contracts must be ` +
      `owned by a multisig, not a single key.`
    );
  }
  if (!newOwnerKey) {
    throw new Error(
      "--allow-eoa needs NEW_OWNER_KEY (the new wallet's private key) so the " +
      "script can prove you control the target address."
    );
  }
  let derived;
  try { derived = new ethers.Wallet(newOwnerKey).address; }
  catch { throw new Error("NEW_OWNER_KEY is not a valid private key"); }
  if (derived !== address) {
    throw new Error(
      `NEW_OWNER_KEY controls ${derived}, not ${address}. Refusing: the target ` +
      `address is not the wallet you hold the key for.`
    );
  }
  return { address, kind: "eoa" };
}
