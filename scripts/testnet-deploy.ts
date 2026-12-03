import { execFileSync } from "node:child_process";

import { localHydrexStocks, seedHydrexPool } from "../src/backend/services/onchain/hydrex-fixture";
import { rampFixtureSpecs, seedRampFixture } from "../src/backend/services/onchain/ramp-fixture";
import { chainlinkSource } from "../src/backend/services/ramp/paystack/chainlink-source";
import { persistNetwork } from "../src/backend/services/onchain/networks";
import { testnetService, testnetRpcUrl, waitForRpc, type DeployContractSpec } from "../src/backend/services/onchain/testnet";

const STOCK_SUPPLY = 1_000_000n * 10n ** 18n;
const POOL_SHARES = 500_000n;

async function main(): Promise<void> {
  const url = testnetRpcUrl();
  await waitForRpc(url);
  execFileSync("forge", ["build"], { stdio: "inherit" });
  const manifest = await testnetService.deploy([
    { name: "TestSettlementToken", artifact: "TestSettlementToken", args: ["V3ST Test USDC", "tUSDC", 6] },
    { name: "TestStockRegistry", artifact: "TestStockRegistry", args: [] },
    { name: "O1RouterReplica", artifact: "O1RouterReplica", args: [] },
    { name: "HydropumpLockerReplica", artifact: "HydropumpLockerReplica", args: [] },
    { name: "StockDistributionReplica", artifact: "StockDistributionReplica", args: [] },
    { name: "HookFeeReplica", artifact: "HookFeeReplica", args: [] },
    ...localHydrexStocks.map(({ name, symbol }): DeployContractSpec => ({
      name: `StockToken${symbol}`, artifact: "TestStockToken", args: [name, symbol, STOCK_SUPPLY],
    })),
    ...localHydrexStocks.map(({ symbol }): DeployContractSpec => ({
      name: `HydrexPool${symbol}`,
      artifact: "HydrexPoolReplica",
      args: (deployed) => [deployed.TestSettlementToken!.address, deployed[`StockToken${symbol}`]!.address],
    })),
    ...rampFixtureSpecs(),
  ]);
  // --live-fx relays Chainlink's current NGN / USD round (read-only Base mainnet
  // call); otherwise the mirror starts from a synthetic N1,600 round.
  const live = process.argv.includes("--live-fx") ? await chainlinkSource().latestRound() : undefined;
  const round = await seedRampFixture(manifest, live);
  console.log(`  mirrored ${live ? "live Chainlink" : "synthetic"} NGN / USD round ${round.roundId} (answer ${round.answer})`);
  await persistNetwork(manifest);
  const { publicClientFor, walletClientFor, relayerAccount, stockAssetKey } = await import(
    "../src/backend/services/onchain/testnet"
  );
  const { stockRegistryAbi } = await import("../src/backend/services/onchain/abis");
  const publicClient = publicClientFor(url);
  const wallet = walletClientFor(relayerAccount(), url);
  const registry = manifest.contracts.TestStockRegistry!.address;
  for (const { symbol, name, referencePriceMicroUsd } of localHydrexStocks) {
    const token = manifest.contracts[`StockToken${symbol}`]!.address;
    const key = await wallet.writeContract({
      address: registry,
      abi: stockRegistryAbi,
      functionName: "registerInstrument",
      args: [
        token,
        stockAssetKey(manifest, token),
        symbol,
        name,
        18,
        "stock",
        "V3ST fixture issuer",
        "tokenized stock exposure; no voting or direct redemption rights",
      ],
    });
    await publicClient.waitForTransactionReceipt({ hash: key });
    await seedHydrexPool(
      manifest,
      manifest.contracts[`HydrexPool${symbol}`]!.address,
      token,
      POOL_SHARES * referencePriceMicroUsd,
      POOL_SHARES * 10n ** 18n,
    );
    console.log(`  registered ${symbol} at ${token}`);
  }
  console.log(`deployed ${Object.keys(manifest.contracts).length} test contracts`);
  console.log(`networkId=${manifest.networkId} deploymentId=${manifest.deploymentId}`);
  for (const [name, entry] of Object.entries(manifest.contracts)) {
    console.log(`  ${name}: ${entry.address} (abi ${entry.abiHash})`);
  }
  console.log(`relayer=${manifest.relayerAddress} manifest=.testnet/manifest.json`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
