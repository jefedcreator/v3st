import { existsSync, readFileSync } from "node:fs";

import { assertBetaRuntime } from "../src/backend/integrations/beta-policy";
import { PUBLIC_TICKERS } from "../src/backend/content/stock-profiles";
import { BASE_SEPOLIA_CHAIN_ID, TESTNET_CHAIN_ID } from "../src/backend/integrations/onchain-policy";
import { localHydrexStocks } from "../src/backend/services/onchain/hydrex-fixture";
import { manifestFor, manifestPathFor, verifyManifest, type NetworkManifest } from "../src/backend/services/onchain/manifests";
import { hydrexStrategyDeployment } from "../src/backend/services/onchain/providers/hydrex/pool";
import type { TestnetManifest } from "../src/backend/services/onchain/testnet";
import { assetKey } from "../src/backend/services/onchain/types";
import { fetchStocksCatalog } from "../src/backend/services/stocks/base-stocks-client";
import { coinbaseNav } from "../src/backend/services/stocks/coinbase-nav";
import type { ReferenceStock } from "../src/backend/services/stocks/reference";
import { stockService } from "../src/backend/services/stocks";
import { treasuryService } from "../src/backend/services/treasury";
import { walletService } from "../src/backend/services/wallets";
import type { Chain } from "../src/backend/services/wallets/chains";
import { db, withTx, type Tx } from "../src/server/db";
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
  const manifestFile = manifestPathFor(TESTNET_CHAIN_ID);
  if (existsSync(manifestFile)) {
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as TestnetManifest;
    const network = await db.onchainNetwork.findUnique({
      where: { deploymentId: manifest.deploymentId },
    });
    if (network) {
      for (const { symbol, name, referencePriceMicroUsd } of localHydrexStocks) {
        const entry = manifest.contracts[`StockToken${symbol}`];
        if (!entry) continue;
        const pool = manifest.contracts[`HydrexPool${symbol}`];
        const reference = symbol === "TSTA"
          ? "base:8453:0x1111111111111111111111111111111111111111"
          : "base:8453:0x2222222222222222222222222222222222222222";
        const assetKeyValue = `testnet-${manifest.deploymentId}:${manifest.chainId}:${entry.address.toLowerCase()}`;
        await stockService.upsertCatalog([
          {
            symbol,
            // The customer catalog lists only rows whose displayTicker has a profile.
            displayTicker: symbol,
            assetKey: assetKeyValue,
            name: `${name} (testnet)`,
            chain: "testnet",
            network: { connect: { id: network.id } },
            tokenAddress: entry.address,
            decimals: 18,
            enabled: true,
            simPriceMicroUsdc: referencePriceMicroUsd,
            simWeeklyEarningMicroPerShare: 0n,
            referencePriceMicroUsd: pool ? referencePriceMicroUsd : undefined,
            referenceBasis: pool ? "share_price" : undefined,
            referenceAsOf: pool ? new Date() : undefined,
            provenance: {
              integration_kind: "local_testnet_replica",
              network_id: manifest.networkId,
              deployment_id: manifest.deploymentId,
              reference_asset_key: reference,
              hydrexPool: pool?.address ?? null,
            },
          },
        ]);
      }
      console.log(`seeded testnet catalog rows for deployment ${manifest.deploymentId}`);
    }
  }
}

async function seedEarnProduct(
  tx: Tx,
  manifest: NetworkManifest,
  ticker: string,
  stock: { id: string; assetKey: string },
): Promise<void> {
  const settlement = manifest.contracts.TestSettlementToken;
  const positionManager = manifest.external.HydrexPositionManager;
  const pool = manifest.external[`HydrexPool_${ticker}`];
  if (!settlement || !positionManager || !pool) {
    throw new Error(`Base Sepolia has no complete Earn deployment for ${ticker}`);
  }
  const key = `hydrex-${ticker.toLowerCase()}-usdc-basesepolia-v2`;
  const strategy = await tx.strategy.upsert({
    where: { key },
    create: {
      providerId: "hydrex",
      key,
      name: `Hydrex t${ticker}/USDC liquidity (Base Sepolia)`,
      version: "2.0.0",
      disclosureVersion: "1.0.0",
      inputAssets: [
        assetKey("basesepolia", manifest.chainId, settlement.address),
        stock.assetKey,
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
    update: {},
  });
  const configuration = hydrexStrategyDeployment(manifest, strategy);
  const saved = strategy.provenance;
  if (
    !configuration || !configuration.inputAssets.includes(stock.assetKey) ||
    !saved || typeof saved !== "object" || Array.isArray(saved) || saved.stockId !== stock.id
  ) {
    throw new Error(`Existing Earn product ${key} belongs to a different deployment`);
  }
}

async function main(): Promise<void> {
  assertBetaRuntime(process.env);
  const sepoliaManifestFile = manifestPathFor(BASE_SEPOLIA_CHAIN_ID);
  const stocksOnly = process.argv.includes("--stocks-only");
  const earnOnly = process.argv.includes("--earn-only");
  if (stocksOnly && earnOnly) throw new Error("Choose either --stocks-only or --earn-only");
  const hasSepoliaManifest = existsSync(sepoliaManifestFile) || Boolean(process.env.BASE_SEPOLIA_MANIFEST_JSON);
  if ((stocksOnly || earnOnly) && !hasSepoliaManifest) {
    throw new Error("Base Sepolia stock deployment manifest is missing");
  }
  if (!stocksOnly && !earnOnly) await seedLocalBeta(sepoliaManifestFile);

  if (hasSepoliaManifest) {
    const manifest = manifestFor(BASE_SEPOLIA_CHAIN_ID);
    const stockTokenEntries = Object.entries(manifest.contracts).filter(([name]) =>
      name.startsWith("StockToken_"),
    );
    if (stockTokenEntries.length === 0) {
      if (stocksOnly || earnOnly) throw new Error("Base Sepolia manifest has no deployed stocks");
      console.log("Beta seed complete");
      return;
    }
    const verified = await verifyManifest(BASE_SEPOLIA_CHAIN_ID);
    if (!verified.ok) throw new Error(`Base Sepolia deployment unavailable: ${verified.reason}`);
    if (earnOnly) {
      const listings = new Map(stockTokenEntries.map(([name, token]) => [
        assetKey("basesepolia", manifest.chainId, token.address),
        name.slice("StockToken_".length),
      ]));
      const count = await withTx(async (tx) => {
        const stocks = await tx.stock.findMany({
          where: {
            assetKey: { in: [...listings.keys()] },
            chain: "basesepolia",
            enabled: true,
            delisted: false,
            network: { deploymentId: manifest.deploymentId },
          },
          select: { id: true, assetKey: true, displayTicker: true },
        });
        if (stocks.length === 0) throw new Error("Import the Base Sepolia stock catalog before adding Earn products");
        for (const stock of stocks) {
          const ticker = stock.assetKey && listings.get(stock.assetKey);
          if (!stock.assetKey || !ticker || ticker !== stock.displayTicker) {
            throw new Error("The imported stock catalog does not match the Base Sepolia deployment");
          }
          await seedEarnProduct(tx, manifest, ticker, { id: stock.id, assetKey: stock.assetKey });
        }
        return stocks.length;
      });
      console.log(`Base Sepolia Earn catalog verified for ${count} stocks`);
      return;
    }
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
    if (!manifest.external.HydrexPositionManager || !manifest.contracts.TestSettlementToken) {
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
        if (!stocksOnly && stock.assetKey) {
          await seedEarnProduct(tx, manifest, ticker, { id: stock.id, assetKey: stock.assetKey });
        }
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
