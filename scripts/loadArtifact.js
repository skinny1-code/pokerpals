// scripts/loadArtifact.js — load a contract's ABI + bytecode for a standalone deploy.
//
// Reads the Hardhat build output, i.e. bytecode compiled from the source in this
// checkout. It used to read committed bytecode from scripts/artifacts/ instead,
// which was wrong for a real deploy in two ways:
//
//   1. Those bytes were not reproducible. solc's native and WASM builds of the
//      SAME version (0.8.26) emit different code for immutable references, so a
//      file generated where only the WASM compiler is available does not match
//      what a normal `npm run compile` produces. CI caught exactly this.
//   2. A committed copy goes stale silently. PokerHandle and HandleRenderer sat
//      at pre-rebrand bytecode for weeks; deploying from them would have
//      succeeded and minted ERC-721s permanently named "PokerVsPlayer Handle".
//
// Compiling first also means the deployed bytes match the source an explorer
// verifies against.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const BUILD_DIR = 'artifacts/contracts';

export function loadArtifact(name) {
  if (!existsSync(BUILD_DIR)) {
    throw new Error(
      `No compiled contracts found. Run \`npm run compile\` first — a deploy ` +
      `uses bytecode built from this checkout's source, not a committed copy.`
    );
  }
  for (const dir of readdirSync(BUILD_DIR)) {
    const p = join(BUILD_DIR, dir, `${name}.json`);
    if (!existsSync(p)) continue;
    const a = JSON.parse(readFileSync(p, 'utf8'));
    if (!a.bytecode || a.bytecode === '0x') {
      throw new Error(`${name} compiled to empty bytecode — is it an interface?`);
    }
    return { abi: a.abi, bytecode: a.bytecode };
  }
  throw new Error(`No compiled artifact for ${name}. Run \`npm run compile\`.`);
}
