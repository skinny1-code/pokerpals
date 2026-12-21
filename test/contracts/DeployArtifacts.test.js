import { expect } from "chai";
import { readFileSync, readdirSync, existsSync } from "fs";
import { join } from "path";
import { loadArtifact } from "../../scripts/loadArtifact.js";

/**
 * The standalone deploy scripts (deployLottery, redeployHandle) used to ship
 * committed bytecode from scripts/artifacts/. That had two failure modes, and
 * both actually happened:
 *
 *   - the copies went stale (PokerHandle sat at pre-rebrand bytecode — deploying
 *     it would have minted ERC-721s permanently named "PokerVsPlayer Handle");
 *   - the copies were not reproducible: solc's native and WASM builds of the
 *     same version emit different code for immutable references, so a file
 *     generated in a sandbox with only the WASM compiler fails a byte-for-byte
 *     check in CI, which has the native one. CI caught exactly that.
 *
 * So the scripts now compile from source via scripts/loadArtifact.js, and this
 * file guards the things that are still worth guarding.
 */
describe("deploy artifacts", () => {
  const STANDALONE = ["scripts/deployLottery.js", "scripts/redeployHandle.js", "scripts/deployHandle.js"];
  const STALE_STRINGS = ["PokerVsPlayer", "POKERVSPLAYER", "PokerChips", "All In", "ALLIN"];

  it("no committed bytecode remains for the deploy scripts to ship", () => {
    expect(existsSync("scripts/artifacts"), "scripts/artifacts/ is back").to.equal(false);
  });

  for (const script of STANDALONE) {
    if (!existsSync(script)) continue;
    it(`${script} deploys compiled source, not a committed copy`, () => {
      const src = readFileSync(script, "utf8");
      expect(src.includes("./artifacts/"), `${script} still reads scripts/artifacts/`).to.equal(false);
      expect(src.includes("scripts/artifacts"), `${script} still reads scripts/artifacts/`).to.equal(false);
    });
  }

  it("loadArtifact returns ABI + bytecode for every standalone-deployed contract", () => {
    for (const name of ["StakerLottery", "PokerHandle", "HandleRenderer"]) {
      const a = loadArtifact(name);
      expect(Array.isArray(a.abi), `${name} abi`).to.equal(true);
      expect(a.bytecode.startsWith("0x") && a.bytecode.length > 100, `${name} bytecode`).to.equal(true);
    }
  });

  it("loadArtifact refuses a contract that has not been compiled", () => {
    let threw = false;
    try { loadArtifact("DoesNotExist"); } catch (e) { threw = /npm run compile/.test(e.message); }
    expect(threw, "expected a message pointing at `npm run compile`").to.equal(true);
  });

  it("compiled bytecode carries no pre-rebrand string", () => {
    // Same check the pinned-artifact test did, pointed at the real build: it
    // catches a deploy from a stale checkout, which is the remaining way a
    // mis-branded contract could reach a chain.
    const dir = "artifacts/contracts";
    for (const sol of readdirSync(dir)) {
      for (const f of readdirSync(join(dir, sol)).filter(f => f.endsWith(".json") && !f.endsWith(".dbg.json"))) {
        const a = JSON.parse(readFileSync(join(dir, sol, f), "utf8"));
        if (!a.bytecode || a.bytecode === "0x") continue;
        const text = Buffer.from(a.bytecode.slice(2), "hex").toString("latin1");
        for (const s of STALE_STRINGS) {
          expect(text.includes(s), `${f} contains "${s}"`).to.equal(false);
        }
      }
    }
  });
});
