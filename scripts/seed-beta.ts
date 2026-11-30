import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { assertBetaRuntime } from "../src/backend/integrations/beta-policy";
import { PUBLIC_TICKERS } from "../src/backend/content/stock-profiles";
import { BASE_SEPOLIA_CHAIN_ID } from "../src/backend/integrations/onchain-policy";
import { manifestFor, manifestPathFor, verifyManifest } from "../src/backend/services/onchain/manifests";
import type { TestnetManifest } from "../src/backend/services/onchain/testnet";
import { fetchStocksCatalog } from "../src/backend/services/stocks/base-stocks-client";
import { coinbaseNav } from "../src/backend/services/stocks/coinbase-nav";
import type { ReferenceStock } from "../src/backend/services/stocks/reference";
import { stockService } from "../src/backend/services/stocks";
import { treasuryService } from "../src/backend/services/treasury";
import { walletService } from "../src/backend/services/wallets";
import type { Chain } from "../src/backend/services/wallets/chains";
import { db, withTx } from "../src/server/db";
import { sha256Hex } from "../src/utils";
import { toDbRaw } from "../src/utils/asset-units";

function seedTokenAddress(symbol: string): string {
  return `0x${sha256Hex(`v3st:seed:${symbol}`).slice(0, 40)}`;
}

async function seedLocalBeta(sepoliaManifestFile: string): Promise<void> {
  await walletService.ensureTreasuryWallets();
  const opening: {
    treasuryMicroUsdc: Partial<Record<Chain, bigint>>;
    floatMicroUsd: bigint;
  } = {
    treasuryMicroUsdc: { base: 100_000_000_000n, solana: 0n },
    floatMicroUsd: 10_000_000_000n,
  };
  if (existsSync(sepoliaManifestFile)) {
    opening.treasuryMicroUsdc.basesepolia = 1_000_000_000_000n;
  }
  await treasuryService.seedOpeningBalances(opening);
  await stockService.upsertCatalog([
    {
      symbol: "TSTA",
      displayTicker: "TSTA",
      assetKey: `sim:base:${seedTokenAddress("TSTA").toLowerCase()}`,
      name: "Test Stock A (simulated)",
      chain: "base",
      tokenAddress: seedTokenAddress("TSTA"),
      decimals: 6,
      enabled: true,
      simPriceMicroUsdc: 2_000_000n,
      simWeeklyEarningMicroPerShare: 200_000n,
    },
    {
      symbol: "TSTB",
      displayTicker: "TSTB",
      assetKey: `sim:base:${seedTokenAddress("TSTB").toLowerCase()}`,
      name: "Test Stock B (simulated)",
      chain: "base",
      tokenAddress: seedTokenAddress("TSTB"),
      decimals: 6,
      enabled: true,
      simPriceMicroUsdc: 5_000_000n,
      simWeeklyEarningMicroPerShare: 250_000n,
    },
  ]);
  const manifestFile = path.join(process.cwd(), ".testnet", "manifest.json");
  if (existsSync(manifestFile)) {
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as TestnetManifest;
    const network = await db.onchainNetwork.findUnique({
      where: { deploymentId: manifest.deploymentId },
    });
    if (network) {
      for (const [contractName, symbol, name, reference] of [
        ["StockTokenTSTA", "TSTA", "Test Stock A (testnet)", "base:8453:0x1111111111111111111111111111111111111111"],
        ["StockTokenTSTB", "TSTB", "Test Stock B (testnet)", "base:8453:0x2222222222222222222222222222222222222222"],
      ] as const) {
        const entry = manifest.contracts[contractName];
        if (!entry) continue;
        const assetKeyValue = `testnet-${manifest.deploymentId}:${manifest.chainId}:${entry.address.toLowerCase()}`;
        await stockService.upsertCatalog([
          {
            symbol,
            // The customer catalog lists only rows whose displayTicker has a profile.
            displayTicker: symbol,
            assetKey: assetKeyValue,
            name,
            chain: "testnet",
            network: { connect: { id: network.id } },
            tokenAddress: entry.address,
            decimals: 18,
            enabled: true,
            simPriceMicroUsdc: 2_000_000n,
            simWeeklyEarningMicroPerShare: 0n,
            provenance: {
              integration_kind: "local_testnet_replica",
              network_id: manifest.networkId,
              deployment_id: manifest.deploymentId,
              reference_asset_key: reference,
            },
          },
        ]);
      }
      console.log(`seeded testnet catalog rows for deployment ${manifest.deploymentId}`);
    }
  }
}

async function main(): Promise<void> {
  assertBetaRuntime(process.env);
  const sepoliaManifestFile = manifestPathFor(BASE_SEPOLIA_CHAIN_ID);
  const stocksOnly = process.argv.includes("--stocks-only");
  const hasSepoliaManifest = existsSync(sepoliaManifestFile) || Boolean(process.env.BASE_SEPOLIA_MANIFEST_JSON);
  if (stocksOnly && !hasSepoliaManifest) {
    throw new Error("Base Sepolia stock deployment manifest is missing");
  }
  if (!stocksOnly) await seedLocalBeta(sepoliaManifestFile);

  if (hasSepoliaManifest) {
    const manifest = manifestFor(BASE_SEPOLIA_CHAIN_ID);
    const stockTokenEntries = Object.entries(manifest.contracts).filter(([name]) =>
      name.startsWith("StockToken_"),
    );
    if (stockTokenEntries.length === 0) {
      if (stocksOnly) throw new Error("Base Sepolia manifest has no deployed stocks");
      console.log("Beta seed complete");
      return;
    }
    const verified = await verifyManifest(BASE_SEPOLIA_CHAIN_ID);
    if (!verified.ok) throw new Error(`Base Sepolia deployment unavailable: ${verified.reason}`);
    const tickers = stockTokenEntries.map(([name]) => name.slice("StockToken_".length));
    type Quote = Pick<ReferenceStock,
      "assetKey" | "referencePriceMicroUsd" | "referenceBasis" | "referenceAsOf" | "multiplierWad"
    >;
    const references = new Map<string, Quote>(
      (await coinbaseNav.read(tickers)).map((reference) => [reference.ticker, reference]),
    );
    const otherTickers = tickers.filter((ticker) => !PUBLIC_TICKERS.includes(ticker));
    if (otherTickers.length > 0) {
      for (const reference of await fetchStocksCatalog()) {
        const ticker = reference.symbol.replace(/c$/, "");
        if (otherTickers.includes(ticker)) references.set(ticker, reference);
      }
    }
    const positionManager = manifest.external.HydrexPositionManager;
    const settlement = manifest.contracts.TestSettlementToken;
    if (!positionManager || !settlement) {
      throw new Error("Base Sepolia manifest is missing the settlement token or position manager");
    }
    const stocks = stockTokenEntries.map(([name, token]) => {
      const ticker = name.slice("StockToken_".length);
      const pool = manifest.external[`HydrexPool_${ticker}`];
      const reference = references.get(ticker);
      if (!pool || !reference) throw new Error(`Missing pool or price reference for ${ticker}`);
      return { ticker, token, pool, reference };
    });
    await withTx(async (tx) => {
      const network = await tx.onchainNetwork.upsert({
        where: { deploymentId: manifest.deploymentId },
        create: {
          networkId: manifest.networkId,
          chainId: manifest.chainId,
          kind: manifest.integrationKind,
          genesisHash: manifest.genesisHash,
          deploymentId: manifest.deploymentId,
          label: manifest.label,
          rpcLoopback: false,
        },
        update: { networkId: manifest.networkId, genesisHash: manifest.genesisHash },
      });
      for (const { ticker, token: stockToken, pool, reference } of stocks) {
        const provenance = {
          integration_kind: "verified_provider_testnet",
          network_id: manifest.networkId,
          deployment_id: manifest.deploymentId,
          standInFor: reference.assetKey,
          hydrexPool: pool.address,
        };
        const referenceFields = {
          referencePriceMicroUsd: reference.referencePriceMicroUsd,
          referenceBasis: reference.referenceBasis,
          referenceAsOf: reference.referenceAsOf,
          multiplierWad: toDbRaw(reference.multiplierWad),
        };
        const stock = await tx.stock.upsert({
          where: { assetKey: `basesepolia:${manifest.chainId}:${stockToken.address.toLowerCase()}` },
          create: {
            symbol: `t${ticker}`,
            displayTicker: ticker,
            assetKey: `basesepolia:${manifest.chainId}:${stockToken.address.toLowerCase()}`,
            name: `${ticker} (test token)`,
            chain: "basesepolia",
            networkId: network.id,
            tokenAddress: stockToken.address,
            decimals: 18,
            enabled: true,
            simPriceMicroUsdc: 0n,
            simWeeklyEarningMicroPerShare: 0n,
            provenance,
            ...referenceFields,
          },
          update: {
            displayTicker: ticker,
            networkId: network.id,
            provenance,
            ...referenceFields,
          },
        });
        console.log(`seeded Base Sepolia stand-in ${ticker}: stock ${stock.assetKey} pool ${pool.address}`);
        if (stocksOnly) continue;
        await tx.strategy.upsert({
          where: { key: `hydrex-${ticker.toLowerCase()}-usdc-basesepolia-v2` },
          create: {
            providerId: "hydrex",
            key: `hydrex-${ticker.toLowerCase()}-usdc-basesepolia-v2`,
            name: `Hydrex t${ticker}/USDC liquidity (Base Sepolia)`,
            version: "2.0.0",
            disclosureVersion: "1.0.0",
            inputAssets: [
              `basesepolia:${manifest.chainId}:${settlement.address.toLowerCase()}`,
              stock.assetKey!,
            ],
            receiptAsset: "receipt",
            rewardAssets: [],
            separateClaim: true,
            maxUsdEquivalent: "1000000000000",
            provenance: {
              kind: "hydrex_nft",
              chainId: manifest.chainId,
              pool: pool.address,
              positionManager: positionManager.address,
              stockId: stock.id,
            },
          },
          update: {
            provenance: {
              kind: "hydrex_nft",
              chainId: manifest.chainId,
              pool: pool.address,
              positionManager: positionManager.address,
              stockId: stock.id,
            },
          },
        });
      }
      // The v1 single-stock rows stay visible to existing holders but are no longer
      // offered: the v2 catalog replaces them.
      const legacyToken = manifest.contracts.StockTokenAAPL;
      if (legacyToken && manifest.contracts.StockToken_AAPL) {
        await tx.stock.updateMany({
          where: { assetKey: `basesepolia:${manifest.chainId}:${legacyToken.address.toLowerCase()}` },
          data: { enabled: false },
        });
        if (!stocksOnly) {
          await tx.strategy.updateMany({
            where: { key: "hydrex-aapl-usdc-basesepolia" },
            data: { enabled: false },
          });
        }
      }
    });
  }
  console.log(stocksOnly ? "Base Sepolia stock catalog seeded" : "Beta seed complete");
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
