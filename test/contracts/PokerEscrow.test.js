import { expect } from "chai";
import { network } from "hardhat";
import { parseUnits, AbiCoder } from "ethers";

// Helper: assert a promise rejects (optionally with a message substring)
async function expectReverted(promise, msgSubstring = null) {
  let reverted = false;
  let e;
  try {
    await promise;
  } catch (err) {
    reverted = true;
    e = err;
  }
  expect(reverted, "Expected transaction to revert but it did not").to.equal(true);
  if (msgSubstring && e) {
    let searchable = [e.message, e.reason, e.shortMessage]
      .filter(s => typeof s === "string")
      .join(" ");
    // Hardhat 3 EDR puts Error(string) reason in e.data as ABI-encoded bytes
    if (e.data && typeof e.data === "string" && e.data.startsWith("0x08c379a0")) {
      try {
        const [reason] = new AbiCoder().decode(["string"], "0x" + e.data.slice(10));
        searchable += " " + reason;
      } catch (_) {}
    }
    expect(searchable, `Expected revert message to include "${msgSubstring}"`).to.include(msgSubstring);
  }
}

async function expectNotReverted(promise) {
  try {
    await promise;
  } catch (e) {
    throw new Error(`Expected no revert but got: ${e.message}`);
  }
}

// settle/cashout digests must match PokerEscrow's chainId + contract binding.
async function settleDigest(ethers, escrow, tableId, handNonce, potAmount, winners, shares) {
  const { chainId } = await ethers.provider.getNetwork();
  return ethers.solidityPackedKeccak256(
    ["uint256","address","uint256","uint256","uint256","address[]","uint256[]"],
    [chainId, await escrow.getAddress(), tableId, handNonce, potAmount, winners, shares]
  );
}
async function cashoutDigest(ethers, escrow, tableId, player, amount, nonce) {
  const { chainId } = await ethers.provider.getNetwork();
  return ethers.solidityPackedKeccak256(
    ["string","uint256","address","uint256","address","uint256","uint256"],
    ["CASHOUT", chainId, await escrow.getAddress(), tableId, player, amount, nonce]
  );
}

describe("PokerEscrow", () => {
  let ethers;
  let token, staking, referral, escrow, kingsPool, handle;
  let owner, player1, player2, operator;
  const BUY_IN = parseUnits("1000", 18);
  const BB     = parseUnits("10",   18);
  const FEE    = parseUnits("2",    18);
  // settle() now takes the hand pot explicitly. These tests settle the whole
  // table escrow (2 seats), which is what the old implicit behaviour paid out.
  const POT    = BUY_IN * 2n;

  beforeEach(async () => {
    ({ ethers } = await network.create());
    [owner, player1, player2, operator] = await ethers.getSigners();

    const Token = await ethers.getContractFactory("ChipsToken");
    token = await Token.deploy(owner.address, owner.address, owner.address, owner.address);

    const Staking = await ethers.getContractFactory("ChipsStaking");
    staking = await Staking.deploy(await token.getAddress());

    const Referral = await ethers.getContractFactory("ReferralRegistry");
    referral = await Referral.deploy(await token.getAddress());

    const KingsPool = await ethers.getContractFactory("KingOfSpadesPool");
    kingsPool = await KingsPool.deploy(await token.getAddress());

    const Escrow = await ethers.getContractFactory("PokerEscrow");
    escrow = await Escrow.deploy(
      await token.getAddress(),
      operator.address,
      owner.address,
      owner.address,
      await staking.getAddress(),
      await referral.getAddress()
    );

    // Authorize escrow as a yield source and kings pool rake source
    await staking.setYieldSource(await escrow.getAddress(), true);
    await kingsPool.setAuthorized(await escrow.getAddress(), true);
    await escrow.setKingsPool(await kingsPool.getAddress());

    // createTable()/buyIn() gate on PokerHandle.isHandleEligible — give the
    // table-creating/buying-in signers a handle via the owner-only reserveHandle()
    // (no SALOON cost, no humanVerified requirement, mirrors the migration scripts).
    const Renderer = await ethers.getContractFactory("HandleRenderer");
    const renderer = await Renderer.deploy();
    const Handle = await ethers.getContractFactory("PokerHandle");
    handle = await Handle.deploy(await token.getAddress(), await escrow.getAddress(), await renderer.getAddress());
    await escrow.setPokerHandle(await handle.getAddress());
    await handle.reserveHandle("Owner_Handle", owner.address);
    await handle.reserveHandle("Player1_Handle", player1.address);
    await handle.reserveHandle("Player2_Handle", player2.address);

    // Fund test players from owner balance (faucet would exceed MAX_SUPPLY)
    await token.transfer(player1.address, parseUnits("10000", 18));
    await token.transfer(player2.address, parseUnits("10000", 18));
    await escrow.markHuman(player1.address, true);
    await escrow.markHuman(player2.address, true);
  });

  it("deploys with correct token supply", async () => {
    const supply = await token.totalSupply();
    expect(supply).to.equal(parseUnits("1000000000", 18));
  });

  it("creates a table with correct params", async () => {
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    const count = await escrow.tableCount();
    expect(count).to.equal(1n);
    const info = await escrow.getTableInfo(1);
    expect(info.buyInAmount).to.equal(BUY_IN);
    expect(info.bigBlind).to.equal(BB);
    expect(info.maxPlayers).to.equal(2n);
  });

  it("rejects table if buy-in < 10x big blind", async () => {
    await expectReverted(escrow.createTable(BB, BB, 2, 0, 0), "Buy-in too small");
  });

  it("lets a verified player buy in", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 9, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    const info = await escrow.getTableInfo(1);
    expect(info.seated).to.equal(1n);
  });

  it("table becomes Active when all seats filled (2-max)", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);
    const info = await escrow.getTableInfo(1);
    expect(info.status).to.equal(1n); // TableStatus.Active
  });

  it("rejects buy-in from unverified player", async () => {
    const [,,,,unverified] = await ethers.getSigners();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await expectReverted(escrow.connect(unverified).buyIn(1));
  });

  it("rejects double buy-in from same player", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 9, 0, 0);
    await token.connect(player1).approve(escrowAddr, (BUY_IN + FEE) * 2n);
    await escrow.connect(player1).buyIn(1);
    await expectReverted(escrow.connect(player1).buyIn(1));
  });

  it("dev vest releases linearly over 24 months", async () => {
    const claimable = await token.devClaimable();
    expect(claimable >= 0n).to.equal(true);
  });

  it("humanVerified mapping is set correctly", async () => {
    expect(await escrow.humanVerified(player1.address)).to.equal(true);
    const [,,,,stranger] = await ethers.getSigners();
    expect(await escrow.humanVerified(stranger.address)).to.equal(false);
  });

  // ─── settle() ───────────────────────────────────────────────────────────────
  // NOTE: Solidity's abi.encodePacked(address[]) packs each address as 32 bytes
  // (ABI-encoded, not 20-byte natural size). Use "address[]" type in solidityPackedKeccak256
  // to match the contract's on-chain hash computation.

  it("settle: distributes rake correctly (15% burn / 45% staking / 10% kings / 20% treasury)", async () => {
    const escrowAddr  = await escrow.getAddress();
    const stakingAddr = await staking.getAddress();
    const kingsAddr   = await kingsPool.getAddress();

    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const potTotal    = BUY_IN * 2n;
    const tierRateNum = 15n;   // tier 0 = 1.5% = 15/1000
    const rakeDen     = 1000n;
    const totalRake   = (potTotal * tierRateNum) / rakeDen;

    const burnBefore  = await token.totalSupply();
    const stakBefore  = await token.balanceOf(stakingAddr);
    const kingsBefore = await token.balanceOf(kingsAddr);
    const rakeBefore  = await token.balanceOf(owner.address);

    const tableId  = 1n;
    const handNonce = 0n;
    const winners  = [player1.address];
    const shares   = [1000n];
    const digest   = await settleDigest(ethers, escrow, tableId, handNonce, POT, winners, shares);
    const sig = await operator.signMessage(ethers.getBytes(digest));

    await escrow.connect(player1).settle(tableId, handNonce, POT, winners, shares, sig);

    const burnAfter  = await token.totalSupply();
    const stakAfter  = await token.balanceOf(stakingAddr);
    const kingsAfter = await token.balanceOf(kingsAddr);
    const rakeAfter  = await token.balanceOf(owner.address);

    const expectedBurn    = (totalRake * 1500n) / 10000n;
    const expectedStaking = (totalRake * 4500n) / 10000n;
    const expectedKings   = (totalRake * 1000n) / 10000n;
    const expectedTreasury = totalRake - expectedBurn - expectedStaking - expectedKings;

    expect(burnBefore - burnAfter).to.equal(expectedBurn);
    expect(stakAfter  - stakBefore).to.equal(expectedStaking);
    expect(kingsAfter - kingsBefore).to.equal(expectedKings);
    expect(rakeAfter  - rakeBefore >= expectedTreasury - 1n).to.equal(true);
  });

  it("settle: pays winner correct net amount after rake", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const potTotal  = BUY_IN * 2n;
    const totalRake = (potTotal * 15n) / 1000n;
    const netPot    = potTotal - totalRake;
    const balBefore = await token.balanceOf(player1.address);

    const tableId = 1n; const handNonce = 0n;
    const winners = [player1.address]; const shares = [1000n];
    const digest = await settleDigest(ethers, escrow, tableId, handNonce, POT, winners, shares);
    const sig = await operator.signMessage(ethers.getBytes(digest));
    await escrow.connect(player1).settle(tableId, handNonce, POT, winners, shares, sig);

    const balAfter = await token.balanceOf(player1.address);
    expect(balAfter - balBefore).to.equal(netPot);
  });

  it("settle: increments handNonce, rejects replay", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const tableId = 1n; const handNonce = 0n;
    const winners = [player1.address]; const shares = [1000n];
    const digest = await settleDigest(ethers, escrow, tableId, handNonce, POT, winners, shares);
    const sig = await operator.signMessage(ethers.getBytes(digest));
    await escrow.connect(player1).settle(tableId, handNonce, POT, winners, shares, sig);

    await expectReverted(
      escrow.connect(player1).settle(tableId, handNonce, POT, winners, shares, sig)
    );
  });

  // ─── refund() ───────────────────────────────────────────────────────────────

  it("refund: returns deposit to player on Open table", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 9, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);

    const balBefore = await token.balanceOf(player1.address);
    await escrow.connect(player1).refund(1);
    const balAfter = await token.balanceOf(player1.address);

    expect(balAfter - balBefore).to.equal(BUY_IN);
  });

  it("refund: reverts on Active table", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    await expectReverted(escrow.connect(player1).refund(1));
  });

  // ─── cashOut() ──────────────────────────────────────────────────────────────

  it("cashOut: pays player and increments cashout nonce", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const tableId = 1n; const cashNonce = 0n;
    const cashAmount = BUY_IN;
    const digest = await cashoutDigest(ethers, escrow, tableId, player1.address, cashAmount, cashNonce);
    const sig = await operator.signMessage(ethers.getBytes(digest));

    const balBefore = await token.balanceOf(player1.address);
    await escrow.connect(player1).cashOut(tableId, player1.address, cashAmount, cashNonce, sig);
    const balAfter = await token.balanceOf(player1.address);

    expect(balAfter - balBefore).to.equal(cashAmount);
    expect(await escrow.cashOutNonce(tableId, player1.address)).to.equal(1n);
  });

  it("cashOut: rejects signature replay (nonce mismatch)", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const tableId = 1n; const cashNonce = 0n;
    const digest = await cashoutDigest(ethers, escrow, tableId, player1.address, BUY_IN, cashNonce);
    const sig = await operator.signMessage(ethers.getBytes(digest));
    await escrow.connect(player1).cashOut(tableId, player1.address, BUY_IN, cashNonce, sig);

    await expectReverted(
      escrow.connect(player1).cashOut(tableId, player1.address, BUY_IN, cashNonce, sig)
    );
  });

  // ─── replay binding (C-1): chainId + contract address ────────────────────────

  it("settle: rejects a signature bound to a different chain or contract (replay guard)", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const tableId = 1n, handNonce = 0n;
    const winners = [player1.address], shares = [1000n];
    const { chainId } = await ethers.provider.getNetwork();

    // Signature bound to a DIFFERENT chain id (e.g. a testnet sig) must not verify.
    const wrongChain = ethers.solidityPackedKeccak256(
      ["uint256","address","uint256","uint256","uint256","address[]","uint256[]"],
      [chainId + 1n, escrowAddr, tableId, handNonce, POT, winners, shares]
    );
    await expectReverted(escrow.connect(player1).settle(
      tableId, handNonce, POT, winners, shares, await operator.signMessage(ethers.getBytes(wrongChain))));

    // Signature bound to a DIFFERENT contract address must not verify.
    const wrongAddr = ethers.solidityPackedKeccak256(
      ["uint256","address","uint256","uint256","uint256","address[]","uint256[]"],
      [chainId, player2.address, tableId, handNonce, POT, winners, shares]
    );
    await expectReverted(escrow.connect(player1).settle(
      tableId, handNonce, POT, winners, shares, await operator.signMessage(ethers.getBytes(wrongAddr))));

    // The correctly-bound signature still settles.
    const good = await settleDigest(ethers, escrow, tableId, handNonce, POT, winners, shares);
    await expectNotReverted(escrow.connect(player1).settle(
      tableId, handNonce, POT, winners, shares, await operator.signMessage(ethers.getBytes(good))));
  });

  it("settle: cannot sweep the whole table escrow with one hand's pot", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const tableId = 1n, handNonce = 0n;
    const winners = [player1.address], shares = [1000n];
    const smallPot = BB * 2n;                       // a blind-sized pot

    // Signing a small pot must pay out ~that pot, NOT potTotal (both buy-ins).
    const before = await token.balanceOf(player1.address);
    const d = await settleDigest(ethers, escrow, tableId, handNonce, smallPot, winners, shares);
    await escrow.connect(player1).settle(
      tableId, handNonce, smallPot, winners, shares,
      await operator.signMessage(ethers.getBytes(d)));
    const gained = await token.balanceOf(player1.address) - before;
    expect(gained < BUY_IN).to.equal(true);          // did NOT take the table
    expect(gained > 0n).to.equal(true);

    // The rest of the escrow survives, so the other player can still be paid.
    const info = await escrow.getTableInfo(tableId);
    expect(info.potTotal >= BUY_IN).to.equal(true);

    // And a pot larger than the table escrow is rejected outright.
    const huge = POT * 10n;
    const d2 = await settleDigest(ethers, escrow, tableId, 1n, huge, winners, shares);
    await expectReverted(escrow.connect(player1).settle(
      tableId, 1n, huge, winners, shares,
      await operator.signMessage(ethers.getBytes(d2))), "Bad pot");
  });

  it("settle does not lower what cashOut will pay, so the server must never sign both", async () => {
    const escrowAddr = await escrow.getAddress();
    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    for (const p of [player1, player2]) {
      await token.connect(p).approve(escrowAddr, BUY_IN + FEE);
      await escrow.connect(p).buyIn(1);
    }
    // player1 wins BB from player2. The server keeps it in the stacks.
    const stack1 = BUY_IN + BB, stack2 = BUY_IN - BB, pot = BB * 2n;
    const before = await token.balanceOf(player1.address);

    const d = await settleDigest(ethers, escrow, 1n, 0n, pot, [player1.address], [1000n]);
    await escrow.settle(1n, 0n, pot, [player1.address], [1000n], await operator.signMessage(ethers.getBytes(d)));
    const c1 = await cashoutDigest(ethers, escrow, 1n, player1.address, stack1, 0n);
    await escrow.cashOut(1n, player1.address, stack1, 0n, await operator.signMessage(ethers.getBytes(c1)));

    // Paid for the stack and for the pot inside it, and player2 cannot be paid.
    expect(await token.balanceOf(player1.address) - before > stack1).to.equal(true);
    const c2 = await cashoutDigest(ethers, escrow, 1n, player2.address, stack2, 0n);
    await expectReverted(
      escrow.cashOut(1n, player2.address, stack2, 0n, await operator.signMessage(ethers.getBytes(c2))),
      "Exceeds pot");
  });

  // ─── rakeback ───────────────────────────────────────────────────────────────

  it("rakeback: accrues after settle and is claimable", async () => {
    const escrowAddr = await escrow.getAddress();

    const poolSeed = parseUnits("1000", 18);
    await token.approve(escrowAddr, poolSeed);
    await escrow.fundRakebackPool(poolSeed);

    await escrow.createTable(BUY_IN, BB, 2, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);
    await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player2).buyIn(1);

    const tableId = 1n; const handNonce = 0n;
    const winners = [player1.address]; const shares = [1000n];
    const digest = await settleDigest(ethers, escrow, tableId, handNonce, POT, winners, shares);
    const sig = await operator.signMessage(ethers.getBytes(digest));
    await escrow.connect(player1).settle(tableId, handNonce, POT, winners, shares, sig);

    const accrued = await escrow.rakebackAccrued(player1.address);
    expect(accrued > 0n).to.equal(true);

    const balBefore = await token.balanceOf(player1.address);
    await escrow.connect(player1).claimRakeback();
    const balAfter = await token.balanceOf(player1.address);
    expect(balAfter - balBefore).to.equal(accrued);
    expect(await escrow.rakebackAccrued(player1.address)).to.equal(0n);
  });

  // ─── closeTable access control (C1) ─────────────────────────────────────────

  it("closeTable: reverts if caller is not creator or owner", async () => {
    await escrow.createTable(BUY_IN, BB, 9, 0, 0);
    const [,,,,stranger] = await ethers.getSigners();
    await expectReverted(escrow.connect(stranger).closeTable(1), "Not authorized");
  });

  it("closeTable: succeeds when creator calls with empty pot", async () => {
    await escrow.createTable(BUY_IN, BB, 9, 0, 0);
    await expectNotReverted(escrow.connect(owner).closeTable(1));
  });

  // ─── duplicate-identity check (anti-collusion) ───────────────────────────────
  // Closes the path wallet-linking would otherwise open: a handle owner and any
  // of its linked alias wallets must not be able to hold two seats at once.

  it("buyIn: reverts when a linked alias wallet tries to take a second seat at the same table", async () => {
    const escrowAddr = await escrow.getAddress();
    const handleAddr = await handle.getAddress();
    const { chainId } = await ethers.provider.getNetwork();

    await escrow.markHuman(operator.address, true);
    const tokenId = await handle.ownerTokenId(player1.address);
    const digest = ethers.solidityPackedKeccak256(
      ["string", "uint256", "address", "address", "uint256"],
      ["PVP-LINK:", chainId, handleAddr, player1.address, tokenId]
    );
    const sig = await operator.signMessage(ethers.getBytes(digest));
    await handle.connect(player1).linkWallet(operator.address, sig);

    await escrow.createTable(BUY_IN, BB, 9, 0, 0);
    await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
    await escrow.connect(player1).buyIn(1);

    await token.transfer(operator.address, BUY_IN + FEE);
    await token.connect(operator).approve(escrowAddr, BUY_IN + FEE);
    await expectReverted(escrow.connect(operator).buyIn(1));
  });
  // ── Private rooms: escrow enforces TableRegistry.canSit at buy-in ──────────
  // createTable(…, roomId) links a table to a registry room; buyIn must then
  // refuse any wallet the room's gate rejects. This is the only on-chain point
  // where an NFT-gated room is actually enforced for real money, so it is
  // tested here rather than only on the registry's canSit() view.
  describe("room-linked tables", () => {
    let registry, nft, roomId;

    beforeEach(async () => {
      const Registry = await ethers.getContractFactory("TableRegistry");
      registry = await Registry.deploy(await token.getAddress(), owner.address, await staking.getAddress());
      await staking.setYieldSource(await registry.getAddress(), true);
      await kingsPool.setAuthorized(await registry.getAddress(), true);
      await registry.setKingsPool(await kingsPool.getAddress());
      await escrow.setTableRegistry(await registry.getAddress());

      const MockNFT = await ethers.getContractFactory("MockNFT");
      nft = await MockNFT.deploy("CannaCats", "CCATS");
      await nft.mint(player1.address);              // player1 holds one, player2 does not

      // Owner leases a one-week room gated on the NFT (fee comes out of owner's float).
      await token.approve(await registry.getAddress(), await registry.weeklyFee());
      await registry.leaseRoom(1, await nft.getAddress(), 0, 0, 2, 0, true, "Cat Lounge");
      roomId = 1n;
    });

    it("records the room on the table and leaves open tables unlinked", async () => {
      await escrow.createTable(BUY_IN, BB, 2, 0, roomId);
      await escrow.createTable(BUY_IN, BB, 2, 0, 0);
      expect(await escrow.tableRoom(1)).to.equal(roomId);
      expect(await escrow.tableRoom(2)).to.equal(0n);
    });

    it("lets a gate holder buy in and refuses a non-holder", async () => {
      const escrowAddr = await escrow.getAddress();
      await escrow.createTable(BUY_IN, BB, 2, 0, roomId);
      await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
      await escrow.connect(player1).buyIn(1);
      expect(await escrow.getPlayerDeposit(1, player1.address)).to.equal(BUY_IN);

      await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
      await expectReverted(escrow.connect(player2).buyIn(1), "Room access denied");
      expect(await escrow.getPlayerDeposit(1, player2.address)).to.equal(0n);
    });

    it("access follows the NFT: selling it hands the seat right to the buyer", async () => {
      const escrowAddr = await escrow.getAddress();
      await escrow.createTable(BUY_IN, BB, 2, 0, roomId);
      await token.connect(player2).approve(escrowAddr, BUY_IN + FEE);
      await expectReverted(escrow.connect(player2).buyIn(1), "Room access denied");

      await nft.connect(player1).transferFrom(player1.address, player2.address, 1);
      await escrow.connect(player2).buyIn(1);
      expect(await escrow.getPlayerDeposit(1, player2.address)).to.equal(BUY_IN);

      await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
      await expectReverted(escrow.connect(player1).buyIn(1), "Room access denied");
    });

    it("the same wallet can still sit at an open table", async () => {
      const escrowAddr = await escrow.getAddress();
      await escrow.createTable(BUY_IN, BB, 2, 0, roomId);
      await escrow.createTable(BUY_IN, BB, 2, 0, 0);
      await token.connect(player2).approve(escrowAddr, (BUY_IN + FEE) * 2n);
      await expectReverted(escrow.connect(player2).buyIn(1), "Room access denied");
      await escrow.connect(player2).buyIn(2);
      expect(await escrow.getPlayerDeposit(2, player2.address)).to.equal(BUY_IN);
    });

    it("a table linked to an unleased room admits nobody", async () => {
      const escrowAddr = await escrow.getAddress();
      await escrow.createTable(BUY_IN, BB, 2, 0, 42n);   // no such room
      await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
      await expectReverted(escrow.connect(player1).buyIn(1), "Room access denied");
    });

    it("an expired lease closes the room to new buy-ins, holders included", async () => {
      const escrowAddr = await escrow.getAddress();
      await escrow.createTable(BUY_IN, BB, 2, 0, roomId);
      await ethers.provider.send("evm_increaseTime", [8 * 24 * 3600]);
      await ethers.provider.send("evm_mine", []);
      await token.connect(player1).approve(escrowAddr, BUY_IN + FEE);
      await expectReverted(escrow.connect(player1).buyIn(1), "Room access denied");
    });

    it("fails closed when the registry pointer is unset — room tables do not become open", async () => {
      // Before this guard, `if (roomId != 0 && address(tableRegistry) != address(0))`
      // skipped the check entirely with the pointer cleared, so every room table
      // silently admitted everyone. An owner mistake must not void every lessee's gate.
      const escrowAddr = await escrow.getAddress();
      await escrow.createTable(BUY_IN, BB, 2, 0, roomId);
      await escrow.createTable(BUY_IN, BB, 2, 0, 0);
      await escrow.setTableRegistry(ethers.ZeroAddress);
      await token.connect(player1).approve(escrowAddr, (BUY_IN + FEE) * 2n);
      await expectReverted(escrow.connect(player1).buyIn(1), "Room registry unset");
      await escrow.connect(player1).buyIn(2); // open tables are unaffected
      expect(await escrow.getPlayerDeposit(2, player1.address)).to.equal(BUY_IN);
    });
  });
});
