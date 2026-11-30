import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { NetworkManifest } from "@/backend/services/onchain/manifests";

export function writeIsolatedSepoliaManifest(manifest: NetworkManifest): () => void {
  const previousStateDir = process.env.TESTNET_STATE_DIR;
  const stateDir = mkdtempSync(path.join(tmpdir(), "v3st-sepolia-fixture-"));

  try {
    // Preserve the loopback manifest used by the test runner's snapshot hooks.
    if (previousStateDir) {
      const localManifest = path.join(previousStateDir, "manifest.json");
      if (existsSync(localManifest)) {
        copyFileSync(localManifest, path.join(stateDir, "manifest.json"));
      }
    }
    const sepoliaDir = path.join(stateDir, "base-sepolia");
    mkdirSync(sepoliaDir);
    writeFileSync(path.join(sepoliaDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  } catch (error) {
    rmSync(stateDir, { recursive: true, force: true });
    throw error;
  }

  process.env.TESTNET_STATE_DIR = stateDir;
  return () => {
    if (previousStateDir === undefined) {
      delete process.env.TESTNET_STATE_DIR;
    } else {
      process.env.TESTNET_STATE_DIR = previousStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  };
}
