// src/hooks/wallet/useTableRegistry.js
// Private room leasing (TableRegistry contract).

import { useState, useCallback, useEffect, useMemo } from "react";
import { useAccount, useWriteContract, useWaitForTransactionReceipt, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { parseUnits, formatUnits, isAddress } from "viem";
import { wagmiConfig, safeFeeOverrides, hasAllowance, CHIPS_ABI, SALOON, REGISTRY_ABI, TABLE_REGISTRY, ERC721_META_ABI } from "./core";

export function useTableRegistry() {
  const { address }            = useAccount();
  const { writeContractAsync } = useWriteContract();
  const publicClient           = usePublicClient();
  const [txHash, setTxHash]     = useState(null);
  const [status, setStatus]     = useState('idle');
  const [errorMsg, setErrorMsg] = useState(null);

  const { isSuccess: confirmed } = useWaitForTransactionReceipt({ hash: txHash });

  const { data: weeklyFeeRaw } = useReadContract({
    address: TABLE_REGISTRY, abi: REGISTRY_ABI, functionName: 'weeklyFee',
    query: { enabled: !!TABLE_REGISTRY },
  });
  const { data: monthlyFeeRaw } = useReadContract({
    address: TABLE_REGISTRY, abi: REGISTRY_ABI, functionName: 'monthlyFee',
    query: { enabled: !!TABLE_REGISTRY },
  });
  const { data: roomsRaw, refetch: refetchRooms } = useReadContract({
    address: TABLE_REGISTRY, abi: REGISTRY_ABI, functionName: 'getPublicRooms',
    query: { enabled: !!TABLE_REGISTRY, refetchInterval: 15000 },
  });

  const weeklyFee  = weeklyFeeRaw  ? Number(formatUnits(weeklyFeeRaw, 18))  : 33500;
  const monthlyFee = monthlyFeeRaw ? Number(formatUnits(monthlyFeeRaw, 18)) : 100000;

  const publicRooms = useMemo(() => (roomsRaw || []).map(r => ({
    id:          Number(r.id),
    lessee:      r.lessee,
    name:        r.name,
    nftGate:     r.nftGate,
    minBuyIn:    Number(formatUnits(r.minBuyIn, 18)),
    maxBuyIn:    Number(formatUnits(r.maxBuyIn, 18)),
    maxPlayers:  Number(r.maxPlayers),
    gameType:    Number(r.gameType),
    isPublic:    r.isPublic,
    leaseExpiry: Number(r.leaseExpiry),
    dailyRate:   Number(formatUnits(r.dailyRate, 18)),
  })), [roomsRaw]);

  const leaseRoom = useCallback(async ({ name, weeks, months, nftGate, minBuyIn, maxBuyIn, maxPlayers, gameType, isPublic }) => {
    setErrorMsg(null);
    if (!address) { setErrorMsg('Connect your wallet first.'); return null; }
    if (!TABLE_REGISTRY || !SALOON) { setErrorMsg('Contract not configured — run npm run setup:env and restart.'); return null; }
    if (nftGate && !isAddress(nftGate)) { setErrorMsg('NFT gate must be a valid contract address.'); return null; }
    try {
      const useMonths = !!months;
      const count   = BigInt(useMonths ? months : weeks);
      const feeRate = useMonths ? (monthlyFeeRaw ?? 0n) : (weeklyFeeRaw ?? 0n);
      const feeBN   = feeRate * count;
      const nftGateAddr = nftGate ? nftGate : '0x0000000000000000000000000000000000000000';
      const minBuyInBN  = parseUnits(String(minBuyIn || 0), 18);
      const maxBuyInBN  = parseUnits(String(maxBuyIn || 0), 18);
      const feeOverrides = await safeFeeOverrides(publicClient);
      if (!(await hasAllowance(publicClient, address, TABLE_REGISTRY, feeBN))) {
        setStatus('approving');
        const approveTx = await writeContractAsync({
          address: SALOON, abi: CHIPS_ABI, functionName: 'approve',
          args: [TABLE_REGISTRY, feeBN], ...feeOverrides,
        });
        await waitForTransactionReceipt(wagmiConfig, { hash: approveTx, timeout: 30_000 });
      }
      setStatus('leasing');
      const tx = await writeContractAsync({
        address: TABLE_REGISTRY, abi: REGISTRY_ABI,
        functionName: useMonths ? 'leaseRoomMonths' : 'leaseRoom',
        args: [count, nftGateAddr, minBuyInBN, maxBuyInBN, maxPlayers, gameType, isPublic, name],
        ...feeOverrides,
      });
      setTxHash(tx);
      setStatus('idle');
      return tx;
    } catch (e) {
      const msg = e?.shortMessage || e?.message || String(e);
      setErrorMsg(msg);
      setStatus('error');
      return null;
    }
  }, [address, writeContractAsync, publicClient, weeklyFeeRaw, monthlyFeeRaw]);

  useEffect(() => { if (confirmed) refetchRooms(); }, [confirmed, refetchRooms]);

  return { weeklyFee, monthlyFee, publicRooms, leaseRoom, status, txHash, confirmed, errorMsg, refetchRooms };
}

// ─── NFT GATE PROBE ───────────────────────────────────────────────────────────
// Describe an ERC-721 gate: collection name/symbol, whether `holder` owns one,
// and whether the address even behaves like an ERC-721 (TableRegistry.canSit
// only calls balanceOf, so a gate without it rejects everyone forever while the
// lease fee is still charged). Pass gate = null to disable.
//
// Returns { gated, loading, name, symbol, balance (bigint|null), balanceOk, hasCode, failed }.
// balanceOk / hasCode are tri-state: true / false / null (not checked yet).
export function useNftGate(gate, holder) {
  const publicClient = usePublicClient();
  const enabled = !!gate && isAddress(gate) && gate !== '0x0000000000000000000000000000000000000000';
  // balanceOf needs *some* address to probe with even when no wallet is connected.
  const probeAddr = holder && isAddress(holder) ? holder : '0x000000000000000000000000000000000000dEaD';

  const { data, isLoading, isError } = useReadContracts({
    allowFailure: true,
    contracts: enabled ? [
      { address: gate, abi: ERC721_META_ABI, functionName: 'name' },
      { address: gate, abi: ERC721_META_ABI, functionName: 'symbol' },
      { address: gate, abi: ERC721_META_ABI, functionName: 'balanceOf', args: [probeAddr] },
    ] : [],
    query: { enabled, refetchInterval: 30_000, staleTime: 15_000 },
  });

  const [hasCode, setHasCode] = useState(null);
  useEffect(() => {
    setHasCode(null);
    if (!enabled || !publicClient) return;
    let live = true;
    publicClient.getCode({ address: gate })
      .then(code => { if (live) setHasCode(!!code && code !== '0x'); })
      .catch(() => { if (live) setHasCode(null); });
    return () => { live = false; };
  }, [enabled, gate, publicClient]);

  return useMemo(() => {
    if (!enabled) return { gated: false, loading: false, name: '', symbol: '', balance: null, balanceOk: null, hasCode: null, failed: false };
    const [n, sy, b] = data || [];
    const name    = n?.status === 'success' ? String(n.result) : '';
    const symbol  = sy?.status === 'success' ? String(sy.result) : '';
    const balanceOk = !data ? null : b?.status === 'success';
    const balance = b?.status === 'success' && holder ? BigInt(b.result) : null;
    return { gated: true, loading: isLoading, name, symbol, balance, balanceOk, hasCode, failed: isError };
  }, [enabled, data, isLoading, isError, hasCode, holder]);
}

// May `player` sit in `roomId` right now, per the registry (lease live + gate)?
// This is the exact view PokerEscrow.buyIn consults. Returns true/false/null (unknown).
export function useRoomAccess(roomId, player) {
  const enabled = !!TABLE_REGISTRY && !!roomId && Number(roomId) > 0 && !!player && isAddress(player);
  const { data, isLoading } = useReadContract({
    address: TABLE_REGISTRY, abi: REGISTRY_ABI, functionName: 'canSit',
    args: enabled ? [BigInt(roomId), player] : undefined,
    query: { enabled, refetchInterval: 30_000 },
  });
  return { canSit: enabled && data !== undefined ? Boolean(data) : null, loading: isLoading };
}
