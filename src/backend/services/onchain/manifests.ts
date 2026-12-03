import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Address, Hex } from "viem";
import { z } from "zod";

import { BASE_SEPOLIA_CHAIN_ID, TESTNET_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { sha256Hex } from "@/utils";

import { RpcChainMismatch, rpcOn } from "./chains";
import { manifestDir, readManifest, settlementAssetKey, testnetService, TestnetError, type TestnetManifest } from "./testnet";
import type { IntegrationKind } from "./types";

// A network manifest records every contract of one deployment. External (provider-owned)
// contracts carry a code hash so a changed deployment fails closed instead of executing.
export type NetworkManifest = Omit<TestnetManifest, "integrationKind" | "mode"> & {
  integrationKind: IntegrationKind;
  mode: "sandbox" | "simulated";
  external: Record<string, { address: Address; codeHash: string }>;
  // Catalog revision of the deployment (2 = multi-ticker stand-ins).
  catalogVersion?: number;
};

const address = z.custom<Address>((value) => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value));
const hash = z.custom<Hex>((value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value));
const codeHash = z.string().regex(/^[0-9a-f]{64}$/i);
const hostedManifest = z.object({
  networkId: z.literal("basesepolia:84532"),
  chainId: z.literal(BASE_SEPOLIA_CHAIN_ID),
  genesisHash: hash,
  deploymentId: z.string().min(1),
  label: z.string(),
  integrationKind: z.literal("verified_provider_testnet"),
  mode: z.literal("sandbox"),
  rpcUrl: z.string().url(),
  relayerAddress: address,
  contracts: z.record(z.object({ address, abiHash: z.string(), codeHash })),
  external: z.record(z.object({ address, codeHash })),
  deploymentBlock: z.string().optional(),
  deploymentBlockHash: hash.optional(),
  createdAt: z.string().datetime(),
  catalogVersion: z.number().int().positive().optional(),
});

function readHostedManifest(value: string): NetworkManifest {
  try {
    return hostedManifest.parse(JSON.parse(value));
  } catch {
    throw new TestnetError("BASE_SEPOLIA_MANIFEST_JSON must contain a verified Base Sepolia manifest");
  }
}

export function manifestPathFor(chainId: number): string {
  if (chainId === TESTNET_CHAIN_ID) return path.join(manifestDir(), "manifest.json");
  if (chainId === BASE_SEPOLIA_CHAIN_ID) return path.join(manifestDir(), "base-sepolia", "manifest.json");
  throw new TestnetError(`No manifest policy for chain ${chainId}`);
}

export function manifestFor(chainId: number): NetworkManifest {
  if (chainId === TESTNET_CHAIN_ID) {
    const manifest = readManifest();
    return { ...manifest, external: {} };
  }
  const file = manifestPathFor(chainId);
  if (!existsSync(file)) {
    const hosted = process.env.BASE_SEPOLIA_MANIFEST_JSON;
    if (hosted) return readHostedManifest(hosted);
    throw new TestnetError(`No manifest for chain ${chainId} at ${file}; run the network deploy script first`);
  }
  const manifest = JSON.parse(readFileSync(file, "utf8")) as NetworkManifest;
  if (manifest.chainId !== chainId) {
    throw new TestnetError(`Manifest at ${file} declares chain ${manifest.chainId}, expected ${chainId}`);
  }
  return manifest;
}

export type RampContracts = { deploymentId: string; mirror: Address; vault: Address; token: Address };

// The cash ramp's NGN / USD feed mirror and vault on a managed network. Local
// Anvil deploys them with yarn testnet:deploy; Base Sepolia adds them to its
// existing manifest with yarn sepolia:ramp:deploy.
export function rampContracts(chainId: number): RampContracts {
  const manifest = manifestFor(chainId);
  const mirror = manifest.contracts.NgnUsdFeedMirror;
  const vault = manifest.contracts.CashRampVault;
  const token = manifest.contracts.TestSettlementToken;
  if (!mirror || !vault || !token) {
    const command = chainId === TESTNET_CHAIN_ID ? "yarn testnet:deploy" : "yarn sepolia:ramp:deploy";
    throw new TestnetError(`Chain ${chainId} has no cash ramp contracts; run ${command}`);
  }
  return { deploymentId: manifest.deploymentId, mirror: mirror.address, vault: vault.address, token: token.address };
}

// The settlement (test USDC) asset key of a network's deployment. Base Sepolia keys
// use the "basesepolia" namespace: basesepolia:84532:<lowercase address>.
export function settlementAssetKeyOn(chainId: number): string {
  if (chainId === TESTNET_CHAIN_ID) return settlementAssetKey(readManifest());
  const entry = manifestFor(chainId).contracts.TestSettlementToken;
  if (!entry) throw new TestnetError(`Manifest for chain ${chainId} has no TestSettlementToken`);
  return `basesepolia:${chainId}:${entry.address.toLowerCase()}`;
}

// The ledger "chain" namespace of a network: the local replica posts under
// policy.onchain.networkNamespace ("testnet"), Base Sepolia under "basesepolia"
// (the same namespace as its asset keys and Stock.chain), so per-network cash and
// reconciliation never mix balances of two chains.
export function ledgerChainFor(chainId: number): string {
  if (chainId === TESTNET_CHAIN_ID) return "testnet";
  if (chainId === BASE_SEPOLIA_CHAIN_ID) return "basesepolia";
  throw new TestnetError(`No ledger namespace for chain ${chainId}`);
}

type ManifestVerification =
  | { ok: true; manifest: NetworkManifest }
  | { ok: false; kind: "mismatch" | "unavailable"; reason: string };

// The investment and operation jobs can verify the same hosted deployment at
// the same time. Share their outstanding read without caching its result.
let sepoliaVerification: Promise<ManifestVerification> | undefined;

export function verifyManifest(chainId: number): Promise<ManifestVerification> {
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) return verifyCurrentManifest(chainId);
  sepoliaVerification ??= verifyCurrentManifest(chainId).finally(() => {
    sepoliaVerification = undefined;
  });
  return sepoliaVerification;
}

async function verifyCurrentManifest(chainId: number): Promise<ManifestVerification> {
  try {
    if (chainId === TESTNET_CHAIN_ID) {
      const local = readManifest();
      const verified = await testnetService.verify(local);
      if (!verified.ok) return { ok: false, kind: "mismatch", reason: verified.reason ?? "unknown" };
      return { ok: true, manifest: { ...local, external: {} } };
    }
    const manifest = manifestFor(chainId);
    // rpcOn routes through the shared per-chain transport (and the chain-ID check),
    // so non-local chains go through their own endpoint and the test transport applies.
    const reported = await rpcOn<Hex>(chainId, "eth_chainId");
    if (Number(BigInt(reported)) !== chainId) {
      return { ok: false, kind: "mismatch", reason: `node reports chain ${reported}, expected ${chainId}` };
    }
    const contracts: Record<string, { address: Address; codeHash?: string }> = { ...manifest.contracts };
    for (const [name, entry] of Object.entries(manifest.external)) {
      contracts[name] = { address: entry.address, codeHash: entry.codeHash };
    }
    const entries = Object.entries(contracts);
    const concurrentReads = 4;
    for (let index = 0; index < entries.length; index += concurrentReads) {
      const batch = entries.slice(index, index + concurrentReads);
      const codes = await Promise.all(batch.map(([, entry]) =>
        rpcOn<unknown>(chainId, "eth_getCode", [entry.address, "latest"]),
      ));
      for (const [offset, [name, entry]] of batch.entries()) {
        const code = codes[offset];
        if (typeof code !== "string" || !/^0x(?:[a-f0-9]{2})*$/i.test(code)) {
          return { ok: false, kind: "unavailable", reason: `RPC returned invalid bytecode for ${name}` };
        }
        if (code.length === 2) {
          return { ok: false, kind: "mismatch", reason: `contract ${name} missing at ${entry.address}` };
        }
        if (entry.codeHash && sha256Hex(code) !== entry.codeHash) {
          return { ok: false, kind: "mismatch", reason: `contract ${name} code hash mismatch at ${entry.address}` };
        }
      }
    }
    return { ok: true, manifest };
  } catch (error) {
    return {
      ok: false,
      kind: error instanceof RpcChainMismatch ? "mismatch" : "unavailable",
      reason: error instanceof Error ? error.message : "rpc unavailable",
    };
  }
}
