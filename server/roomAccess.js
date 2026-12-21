// server/roomAccess.js
// Private-room access for the game server — extracted so the fail-closed rules
// and the caching are unit-testable without booting the server.
//
// PokerEscrow.createTable(…, roomId) links a table to a TableRegistry room, and
// PokerEscrow.buyIn then requires TableRegistry.canSit(roomId, player): the
// room must be leased and unexpired, and if it carries an ERC-721 gate the
// player must hold one. That is the only place the rule is *enforced*. The
// server mirrors it so a player who cannot sit is told why when they open the
// table, instead of being offered a seat picker that leads to a reverted
// buy-in — and so the lobby can show which room a table belongs to.
//
// Everything here fails closed: an RPC error while deciding access denies the
// seat (the player can retry); an RPC error while merely *describing* the room
// leaves the table un-roomed in memory, which is still safe because the chain
// enforces the gate at buy-in regardless of what the server believes.

const ZERO = '0x0000000000000000000000000000000000000000';

export function createRoomAccess({
  escrow,            // ethers Contract with tableRoom(uint256)
  registry = null,   // ethers Contract with getRoom(uint256), canSit(uint256,address); null = no registry deployed
  nftMeta = null,    // async (gateAddr) => { name, symbol } | null — optional, for display only
  cacheMs = 60_000,  // canSit cache: a sold NFT shows up within a minute
  now = () => Date.now(),
  log = console,
}) {
  const error = (log.error || (() => {})).bind(log);
  const sitCache = new Map(); // `${roomId}:${addrLower}` -> { ok, at }

  /**
   * Which room a chain table belongs to. Returns null for an open table (roomId 0),
   * when no registry is configured, or when the lookup fails.
   * @returns {Promise<null | { roomId:string, name:string, nftGate:string|null, lessee:string, leaseExpiry:number, collection:{name,symbol}|null }>}
   */
  async function roomForTable(tableId) {
    if (!registry || typeof escrow?.tableRoom !== 'function') return null;
    let roomId;
    try {
      roomId = BigInt(await escrow.tableRoom(BigInt(tableId)));
    } catch (e) {
      error(`[Server] tableRoom(${tableId}) failed: ${e.message}`);
      return null;
    }
    if (roomId === 0n) return null;
    try {
      const r = await registry.getRoom(roomId);
      const gate = String(r.nftGate ?? r[3] ?? ZERO);
      const gated = gate.toLowerCase() !== ZERO;
      let collection = null;
      if (gated && nftMeta) {
        try { collection = await nftMeta(gate); } catch { collection = null; }
      }
      return {
        roomId:      roomId.toString(),
        name:        String(r.name ?? r[2] ?? ''),
        nftGate:     gated ? gate : null,
        lessee:      String(r.lessee ?? r[1] ?? ZERO),
        leaseExpiry: Number(r.leaseExpiry ?? r[9] ?? 0),
        collection,
      };
    } catch (e) {
      error(`[Server] getRoom(${roomId}) failed: ${e.message}`);
      // The table is still roomed on-chain; remember that much so JOIN still checks.
      return { roomId: roomId.toString(), name: '', nftGate: null, lessee: ZERO, leaseExpiry: 0, collection: null, unresolved: true };
    }
  }

  /** May `addr` sit in `roomId`? Fail closed on RPC error (a stale allow is never served after an error). */
  async function canSit(roomId, addr) {
    if (!registry) return false;
    const key = `${String(roomId)}:${String(addr).toLowerCase()}`;
    const hit = sitCache.get(key);
    if (hit && now() - hit.at < cacheMs) return hit.ok;
    try {
      const ok = Boolean(await registry.canSit(BigInt(roomId), addr));
      sitCache.set(key, { ok, at: now() });
      return ok;
    } catch (e) {
      error(`[Server] canSit(${roomId}, ${addr}) failed: ${e.message}`);
      sitCache.delete(key);
      return false;
    }
  }

  /** Forget a cached verdict (e.g. after a buy-in succeeded, the chain has spoken). */
  function forget(roomId, addr) {
    sitCache.delete(`${String(roomId)}:${String(addr).toLowerCase()}`);
  }

  /** Player-facing reason for a denial. */
  function denialMessage(room) {
    if (!room) return 'This table belongs to a private room you cannot sit in.';
    const roomName = room.name ? `"${room.name}"` : `room #${room.roomId}`;
    if (room.leaseExpiry && room.leaseExpiry * 1000 <= now()) {
      return `The lease on ${roomName} has expired — nobody can buy in until it is renewed.`;
    }
    if (room.nftGate) {
      const c = room.collection;
      const label = c?.name && c?.symbol && c.name.toLowerCase() !== c.symbol.toLowerCase()
        ? `${c.name} (${c.symbol})` : (c?.name || c?.symbol || `collection ${room.nftGate.slice(0, 6)}…${room.nftGate.slice(-4)}`);
      return `${roomName} is for holders of ${label} — your wallet doesn't hold one, so buy-in would be refused.`;
    }
    return `You are not allowed to sit in ${roomName}.`;
  }

  /** Shape sent to clients (TABLE_LIST, /tables, pubState). */
  function publicRoom(room) {
    if (!room) return null;
    return {
      roomId:     room.roomId,
      name:       room.name || null,
      nftGate:    room.nftGate || null,
      collection: room.collection || null,
    };
  }

  return { roomForTable, canSit, forget, denialMessage, publicRoom };
}
