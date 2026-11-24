import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { type Abi, type Address, type Hex } from "viem";

import { policy } from "../src/backend/config/policy";
import { CHAINLINK_NGN_USD } from "../src/backend/integrations/chainlink";
import { assertBetaRuntime } from "../src/backend/integrations/beta-policy";
import { BASE_SEPOLIA_CHAIN_ID, parseRpcEndpoint } from "../src/backend/integrations/onchain-policy";
import { cashRampVaultAbi, feedMirrorAbi, settlementTokenAbi } from "../src/backend/services/onchain/abis";
import { chainObject, chainTarget, publicClientOn, relayerOn, walletClientOn } from "../src/backend/services/onchain/chains";
import { manifestPathFor, type NetworkManifest } from "../src/backend/services/onchain/manifests";
import { rampReserveOperationId } from "../src/backend/services/onchain/ramp-fixture";
import { abiHash, loadArtifact, rpcRequest } from "../src/backend/services/onchain/testnet";
import { chainlinkSource } from "../src/backend/services/ramp/paystack/chainlink-source";
import { sha256Hex } from "../src/utils";

const CHAIN_ID = BASE_SEPOLIA_CHAIN_ID;

function argValue(flag: string, fallback: string): string {
  const index = process.argv.indexOf(flag);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

// Operator-run only. Adds the cash ramp's NGN / USD feed mirror and vault beside the
// existing Base Sepolia deployment (from yarn sepolia:deploy), relays Chainlink's
// current round and seeds the vault's test reserve. The settlement token, stock
// tokens and pools are untouched, and the deployment ID is kept, so existing
// execution accounts and ledger history stay valid. Stop the worker first: these
// writes are signed directly by the relayer.
async function main(): Promise<void> {
  if (!process.argv.includes("--confirm-public-testnet")) {
    throw new Error("This writes to Base Sepolia. Re-run with --confirm-public-testnet once the operator approves.");
  }
  assertBetaRuntime(process.env);
  const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL;
  if (!rpcUrl) throw new Error("BASE_SEPOLIA_RPC_URL is required");
  if (!process.env.BASE_SEPOLIA_RELAYER_PRIVATE_KEY) {
    throw new Error("BASE_SEPOLIA_RELAYER_PRIVATE_KEY is required (fresh testnet-only key)");
  }
  const endpoint = parseRpcEndpoint(rpcUrl, CHAIN_ID);
  const reserveMicroUsd = BigInt(argValue("--reserve-micro-usd", policy.paystack.vault.reserveSeedMicroUsd.toString()));
  if (reserveMicroUsd <= 0n) throw new Error("--reserve-micro-usd must be positive");

  const file = manifestPathFor(CHAIN_ID);
  if (!existsSync(file)) throw new Error(`No Base Sepolia manifest at ${file}; run yarn sepolia:deploy first`);
  const manifest = JSON.parse(readFileSync(file, "utf8")) as NetworkManifest;
  if (manifest.chainId !== CHAIN_ID) throw new Error(`Manifest declares chain ${manifest.chainId}, expected ${CHAIN_ID}`);
  const token = manifest.contracts.TestSettlementToken?.address;
  if (!token) throw new Error("The Base Sepolia manifest has no TestSettlementToken");
  if (manifest.contracts.NgnUsdFeedMirror || manifest.contracts.CashRampVault) {
    throw new Error("The cash ramp contracts are already in the Base Sepolia manifest");
  }

  const reported = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_chainId");
  if (Number(BigInt(reported)) !== CHAIN_ID) throw new Error(`RPC reports chain ${reported}, expected ${CHAIN_ID}`);
  const publicClient = publicClientOn(CHAIN_ID);
  const walletClient = walletClientOn(CHAIN_ID);
  const relayer = relayerOn(CHAIN_ID);
  if (relayer.address.toLowerCase() !== manifest.relayerAddress.toLowerCase()) {
    throw new Error(`The relayer key controls ${relayer.address}, but the deployment's relayer is ${manifest.relayerAddress}`);
  }
  const owner = await publicClient.readContract({
    address: token, abi: [{ type: "function", name: "owner", inputs: [], outputs: [{ type: "address" }], stateMutability: "view" }],
    functionName: "owner",
  });
  if (owner.toLowerCase() !== relayer.address.toLowerCase()) throw new Error("The relayer does not own the settlement token");

  // Read the source before writing anything: a failed Chainlink read deploys nothing.
  const source = await chainlinkSource().latestRound();
  console.log(`Chainlink ${CHAINLINK_NGN_USD.description} round ${source.roundId}: answer ${source.answer}`);

  execFileSync("forge", ["build"], { stdio: "inherit" });
  const confirmations = chainTarget(CHAIN_ID).confirmations;
  const contracts: NetworkManifest["contracts"] = { ...manifest.contracts };

  async function deploy(name: string, args: unknown[]): Promise<Address> {
    const { abi, bytecode } = loadArtifact(name);
    const hash = await walletClient.deployContract({ account: relayer, chain: chainObject(CHAIN_ID), abi: abi as Abi, bytecode: bytecode as Hex, args });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations });
    if (!receipt.contractAddress) throw new Error(`Deployment of ${name} produced no address`);
    const code = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_getCode", [receipt.contractAddress, "latest"]);
    contracts[name] = { address: receipt.contractAddress, abiHash: abiHash(abi), codeHash: sha256Hex(code) };
    console.log(`  deployed ${name} at ${receipt.contractAddress}`);
    return receipt.contractAddress;
  }

  async function send(label: string, to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<void> {
    await publicClient.simulateContract({ account: relayer.address, chain: chainObject(CHAIN_ID), address: to, abi, functionName, args });
    const hash = await walletClient.writeContract({ account: relayer, chain: chainObject(CHAIN_ID), address: to, abi, functionName, args });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations });
    if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
    console.log(`  ${label}: ${hash}`);
  }

  const mirror = await deploy("NgnUsdFeedMirror", [BigInt(CHAINLINK_NGN_USD.chainId), CHAINLINK_NGN_USD.proxy, relayer.address]);
  const vault = await deploy("CashRampVault", [token, mirror, relayer.address, BigInt(policy.paystack.fx.vaultMaxRoundAgeSeconds)]);
  await send("relayed Chainlink round", mirror, feedMirrorAbi as Abi, "relay", [source.roundId, source.answer, source.startedAt, source.updatedAt]);
  await send("seeded vault reserve", token, settlementTokenAbi as Abi, "managedMint", [rampReserveOperationId(manifest.deploymentId), vault, reserveMicroUsd]);

  const available = await publicClient.readContract({ address: vault, abi: cashRampVaultAbi, functionName: "available" });
  if (available < reserveMicroUsd) throw new Error(`Vault reserve is ${available}, expected at least ${reserveMicroUsd}`);

  writeFileSync(file, JSON.stringify({ ...manifest, contracts }, null, 2));
  console.log(`manifest updated at ${file} (deployment ${manifest.deploymentId} unchanged)`);
  console.log(`mirror=${mirror} vault=${vault} reserve=${available} micro-dollars`);
  console.log("Next: set PAYSTACK_CASH_ENABLED=1 with a Paystack test key and restart the app and worker.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
