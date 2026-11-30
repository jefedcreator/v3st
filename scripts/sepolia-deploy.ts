import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { computePoolAddress, hydrexPositionManagerABI, POOL_DEPLOYER_ADDRESSES, NONFUNGIBLE_POSITION_MANAGER_ADDRESSES, SWAP_ROUTER_ADDRESSES, Token } from "@hydrexfi/hydrex-sdk";
import { getAddress, isAddress, parseAbi, zeroAddress, type Abi, type Address, type Hex } from "viem";

import { policy } from "../src/backend/config/policy";
import { PUBLIC_TICKERS, STOCK_PROFILES } from "../src/backend/content/stock-profiles";
import { assertBetaRuntime } from "../src/backend/integrations/beta-policy";
import { BASE_SEPOLIA_CHAIN_ID, parseRpcEndpoint } from "../src/backend/integrations/onchain-policy";
import { settlementTokenAbi, stockTokenAbi } from "../src/backend/services/onchain/abis";
import { chainObject, chainTarget, keeperOn, publicClientOn, relayerOn, walletClientOn } from "../src/backend/services/onchain/chains";
import { type NetworkManifest, manifestPathFor, verifyManifest } from "../src/backend/services/onchain/manifests";
import { fullRangeTicks, readPoolOn, sqrtPriceX96For } from "../src/backend/services/onchain/providers/hydrex/pool";
import { fetchStocksCatalog } from "../src/backend/services/stocks/base-stocks-client";
import { coinbaseNav } from "../src/backend/services/stocks/coinbase-nav";
import { loadArtifact, rpcRequest } from "../src/backend/services/onchain/testnet";
import { sha256Hex } from "../src/utils";

const CHAIN_ID = BASE_SEPOLIA_CHAIN_ID;
const STOCK_DECIMALS = 18n;
const ownerAbi = parseAbi(["function owner() view returns (address)"]);
// The Base Sepolia manager takes plugin data. The SDK's four-argument ABI is
// for the Base mainnet deployment and returns an unknown selector on Sepolia.
const sepoliaPoolInitializerAbi = parseAbi([
  "function createAndInitializePoolIfNecessary(address token0, address token1, address deployer, uint160 sqrtPriceX96, bytes pluginData) payable returns (address pool)",
]);

function argValue(flag: string, fallback: string): string {
  const index = process.argv.indexOf(flag);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

async function main(): Promise<void> {
  assertBetaRuntime(process.env);
  const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL;
  const relayerKey = process.env.BASE_SEPOLIA_RELAYER_PRIVATE_KEY;
  if (!rpcUrl) throw new Error("BASE_SEPOLIA_RPC_URL is required");
  if (!relayerKey) throw new Error("BASE_SEPOLIA_RELAYER_PRIVATE_KEY is required (fresh testnet-only key)");
  const endpoint = parseRpcEndpoint(rpcUrl, CHAIN_ID);
  if (endpoint.loopback) throw new Error("BASE_SEPOLIA_RPC_URL must not be loopback");

  const tickers = [...new Set(argValue("--tickers", PUBLIC_TICKERS.join(",")).split(",").map((t) => t.trim().toUpperCase()).filter(Boolean))];
  if (tickers.length === 0) throw new Error("At least one stock ticker is required");
  const liquidityMicroUsd = BigInt(argValue("--liquidity-micro-usd", "50000000000"));
  if (liquidityMicroUsd <= 0n) throw new Error("--liquidity-micro-usd must be positive");
  const keeperMultiple = BigInt(argValue("--keeper-multiple", "2"));
  if (keeperMultiple < 0n) throw new Error("--keeper-multiple must be non-negative");
  const [resumeTicker, resumeAddress, extra] = argValue("--resume-stock", "").split("=");
  if (resumeTicker && (!resumeAddress || !isAddress(resumeAddress) || extra !== undefined)) {
    throw new Error("--resume-stock requires TICKER=0x…");
  }

  const publicClient = publicClientOn(CHAIN_ID);
  const walletClient = walletClientOn(CHAIN_ID);
  const relayer = relayerOn(CHAIN_ID);

  const reportedChainId = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_chainId");
  if (Number(BigInt(reportedChainId)) !== CHAIN_ID) {
    throw new Error(`RPC reports chain ${reportedChainId}, expected ${CHAIN_ID}`);
  }

  const hydrex = {
    HydrexPoolDeployer: POOL_DEPLOYER_ADDRESSES[CHAIN_ID] as Address,
    HydrexPositionManager: NONFUNGIBLE_POSITION_MANAGER_ADDRESSES[CHAIN_ID] as Address,
    HydrexSwapRouter: SWAP_ROUTER_ADDRESSES[CHAIN_ID] as Address,
  };
  const manifestFile = manifestPathFor(CHAIN_ID);
  const previousManifest = existsSync(manifestFile)
    ? (JSON.parse(readFileSync(manifestFile, "utf8")) as NetworkManifest)
    : null;
  if (!previousManifest && process.env.BASE_SEPOLIA_MANIFEST_JSON) {
    throw new Error("Restore the active hosted manifest to the deployment directory before extending it");
  }
  const existingSettlement = previousManifest?.contracts.TestSettlementToken?.address;
  if (previousManifest) {
    const verified = await verifyManifest(CHAIN_ID);
    if (!verified.ok) throw new Error(`Cannot extend the current test deployment: ${verified.reason}`);
    if (!existingSettlement || previousManifest.relayerAddress.toLowerCase() !== relayer.address.toLowerCase()) {
      throw new Error("The existing deployment must use the configured relayer and a settlement token");
    }
    const owner = await publicClient.readContract({ address: existingSettlement, abi: ownerAbi, functionName: "owner" });
    if (owner.toLowerCase() !== relayer.address.toLowerCase()) {
      throw new Error("The relayer does not own the existing test settlement token");
    }
  }
  const pending = tickers.filter((ticker) => {
    const stock = previousManifest?.contracts[`StockToken_${ticker}`];
    const pool = previousManifest?.external[`HydrexPool_${ticker}`];
    if (Boolean(stock) !== Boolean(pool)) throw new Error(`Incomplete stock deployment for ${ticker}`);
    return !stock;
  });
  if (resumeTicker && (!existingSettlement || !pending.includes(resumeTicker))) {
    throw new Error("--resume-stock requires an unfinished ticker in the existing deployment");
  }
  if (pending.length === 0) {
    console.log("All requested stock contracts and pools are already deployed");
    return;
  }

  const contracts = previousManifest ? { ...previousManifest.contracts } : {};
  const external = previousManifest ? { ...previousManifest.external } : {};
  for (const [name, address] of Object.entries(hydrex)) {
    if (!address) throw new Error(`SDK has no ${name} address for chain ${CHAIN_ID}`);
    const code = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_getCode", [address, "latest"]);
    if (!code || code === "0x") throw new Error(`${name} at ${address} has no code on Base Sepolia`);
    if (external[name] && external[name].address.toLowerCase() !== address.toLowerCase()) {
      throw new Error(`The installed SDK's ${name} differs from the active deployment`);
    }
    external[name] = { address, codeHash: sha256Hex(code) };
  }

  // Resolve and validate references before submitting any deployment transaction.
  const navByTicker = new Map<string, { microUsd: bigint; name: string }>();
  for (const reference of await coinbaseNav.read(pending)) {
    if (Date.now() - reference.referenceAsOf.getTime() <= policy.onchain.reference.displayMaxAgeSeconds * 1_000) {
      navByTicker.set(reference.ticker, {
        microUsd: reference.referencePriceMicroUsd,
        name: STOCK_PROFILES[reference.ticker]!.name,
      });
    }
  }
  const otherTickers = pending.filter((ticker) => !PUBLIC_TICKERS.includes(ticker));
  if (otherTickers.length > 0) {
    for (const reference of await fetchStocksCatalog()) {
      const ticker = reference.symbol.replace(/c$/, "");
      const age = reference.referenceAsOf ? Date.now() - reference.referenceAsOf.getTime() : NaN;
      if (otherTickers.includes(ticker) && reference.referencePriceMicroUsd &&
        age >= 0 && age <= policy.onchain.reference.displayMaxAgeSeconds * 1_000) {
        navByTicker.set(ticker, { microUsd: reference.referencePriceMicroUsd, name: reference.name });
      }
    }
  }
  const unpriced = pending.filter((ticker) => !navByTicker.has(ticker));
  if (unpriced.length > 0) throw new Error(`No usable stock references for ${unpriced.join(", ")}`);
  console.log(`Verified Base Sepolia stock references and Hydrex contracts for ${pending.join(", ")}`);
  if (process.argv.includes("--check")) return;

  const genesisHash = previousManifest?.genesisHash ??
    (await rpcRequest<{ hash: Hex }>(endpoint.url, CHAIN_ID, "eth_getBlockByNumber", ["0x0", false])).hash;
  execFileSync("forge", ["build"], { stdio: "inherit" });

  async function deploy(name: string, artifact: string, args: unknown[]): Promise<Address> {
    const { abi, bytecode } = loadArtifact(artifact);
    const hash = await walletClient.deployContract({ account: relayer, chain: chainObject(CHAIN_ID), abi: abi as Abi, bytecode: bytecode as Hex, args });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: chainTarget(CHAIN_ID).confirmations });
    if (!receipt.contractAddress) throw new Error(`Deployment of ${name} produced no address`);
    console.log(`  deployed ${name} at ${receipt.contractAddress}`);
    return receipt.contractAddress;
  }

  async function send(label: string, to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<Hex> {
    await publicClient.simulateContract({ account: relayer.address, chain: chainObject(CHAIN_ID), address: to, abi, functionName, args });
    const hash = await walletClient.writeContract({ account: relayer, chain: chainObject(CHAIN_ID), address: to, abi, functionName, args });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: chainTarget(CHAIN_ID).confirmations });
    if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
    console.log(`  ${label}: ${hash}`);
    return hash;
  }

  const keeperAddress = process.env.BASE_SEPOLIA_KEEPER_PRIVATE_KEY ? keeperOn(CHAIN_ID).address : null;
  const keeperReserve = keeperAddress ? keeperMultiple : 0n;
  const resumeToken = resumeAddress ? getAddress(resumeAddress) : null;
  if (resumeToken) {
    const { deployedBytecode } = loadArtifact("TestStockToken");
    const [code, owner, symbol] = await Promise.all([
      publicClient.getCode({ address: resumeToken }),
      publicClient.readContract({ address: resumeToken, abi: ownerAbi, functionName: "owner" }),
      publicClient.readContract({ address: resumeToken, abi: stockTokenAbi, functionName: "symbol" }),
    ]);
    if (!deployedBytecode || code?.toLowerCase() !== deployedBytecode.toLowerCase() ||
      owner.toLowerCase() !== relayer.address.toLowerCase() || symbol !== `t${resumeTicker}`) {
      throw new Error(`Cannot resume ${resumeTicker}: token code, owner or symbol does not match`);
    }
  }
  const settlement = existingSettlement ?? await deploy("TestSettlementToken", "TestSettlementToken", ["V3ST Test USDC", "tUSDC", 6]);
  if (!existingSettlement) {
    const code = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_getCode", [settlement, "latest"]);
    contracts.TestSettlementToken = { address: settlement, abiHash: sha256Hex("TestSettlementToken").slice(0, 16), codeHash: sha256Hex(code) };
  }
  const block = await publicClient.getBlock({ blockTag: "latest" });
  const deploymentId = previousManifest?.deploymentId ?? createHash("sha256")
    .update(JSON.stringify({ genesisHash, chainId: CHAIN_ID, block: block.hash, settlement }))
    .digest("hex")
    .slice(0, 24);
  const manifest: NetworkManifest = {
    networkId: previousManifest?.networkId ?? `basesepolia:${CHAIN_ID}`,
    chainId: CHAIN_ID,
    genesisHash,
    deploymentId,
    label: "Base Sepolia verified provider testnet (Hydrex)",
    integrationKind: "verified_provider_testnet",
    mode: "sandbox",
    rpcUrl: endpoint.url,
    relayerAddress: relayer.address,
    contracts,
    external,
    catalogVersion: 2,
    deploymentBlock: previousManifest?.deploymentBlock ?? block.number.toString(),
    deploymentBlockHash: previousManifest?.deploymentBlockHash ?? block.hash,
    createdAt: previousManifest?.createdAt ?? new Date().toISOString(),
  };
  mkdirSync(path.dirname(manifestFile), { recursive: true });
  const tempFile = `${manifestFile}.${process.pid}.tmp`;
  function saveManifest(): void {
    writeFileSync(tempFile, JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });
    renameSync(tempFile, manifestFile);
  }
  const poolFunding = liquidityMicroUsd * BigInt(pending.length) * (keeperReserve + 1n);
  const balance = await publicClient.readContract({
    address: settlement, abi: settlementTokenAbi, functionName: "balanceOf", args: [relayer.address],
  });
  if (balance < poolFunding) {
    await send("mint test USDC", settlement, settlementTokenAbi, "mint", [relayer.address, poolFunding - balance]);
  }
  const usdcToken = new Token(CHAIN_ID, settlement, 6, "tUSDC", "V3ST Test USDC");
  const pm = hydrex.HydrexPositionManager;

  for (const ticker of pending) {
    const nav = navByTicker.get(ticker)!;
    const entryName = `StockToken_${ticker}`;
    // Stock seed worth `liquidity` at the NAV, plus the keeper's multiple.
    const stockSeed = (liquidityMicroUsd * 10n ** STOCK_DECIMALS) / nav.microUsd;
    const seedWithReserve = stockSeed * (1n + keeperReserve);
    const existingStock = ticker === resumeTicker ? resumeToken : null;
    const stock = existingStock ?? await deploy(entryName, "TestStockToken", [
      `${nav.name} (test token)`, `t${ticker}`, seedWithReserve,
    ]);
    console.log(`  preparing ${ticker} pool with token ${stock}`);
    if (existingStock && await publicClient.readContract({
      address: stock, abi: stockTokenAbi, functionName: "balanceOf", args: [relayer.address],
    }) < seedWithReserve) {
      throw new Error(`The resumed ${ticker} token has insufficient liquidity for this deployment amount`);
    }
    const stockToken = new Token(CHAIN_ID, stock, Number(STOCK_DECIMALS), `t${ticker}`, `${nav.name} (test token)`);
    const [token0, token1] = usdcToken.sortsBefore(stockToken) ? [usdcToken, stockToken] : [stockToken, usdcToken];
    // Algebra prices are token1 per token0 in raw units: sqrtPriceX96 = sqrt(token1/token0) * 2^96.
    // The NAV is raw USDC (micro-USD) per one whole share (10^18 raw stock).
    const usdcIsToken0 = token0.equals(usdcToken);
    const priceNum = usdcIsToken0 ? 10n ** STOCK_DECIMALS : nav.microUsd;
    const priceDen = usdcIsToken0 ? nav.microUsd : 10n ** STOCK_DECIMALS;
    const sqrtPriceX96 = sqrtPriceX96For(priceNum, priceDen);

    const poolAddress = computePoolAddress({
      tokenA: usdcToken,
      tokenB: stockToken,
      poolDeployer: hydrex.HydrexPoolDeployer,
    }) as Address;

    const initArgs = [getAddress(token0.address), getAddress(token1.address), zeroAddress, sqrtPriceX96, "0x"] as const;
    const { result: initializedPool } = await publicClient.simulateContract({
      account: relayer.address,
      address: pm,
      abi: sepoliaPoolInitializerAbi,
      functionName: "createAndInitializePoolIfNecessary",
      args: initArgs,
    });
    if (initializedPool.toLowerCase() !== poolAddress.toLowerCase()) {
      throw new Error(`The position manager returned an unexpected pool address for ${ticker}`);
    }
    await send(
      `createAndInitializePoolIfNecessary ${ticker}`,
      pm,
      sepoliaPoolInitializerAbi,
      "createAndInitializePoolIfNecessary",
      initArgs,
    );
    const poolCode = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_getCode", [poolAddress, "latest"]);
    if (!poolCode || poolCode === "0x") throw new Error(`Pool ${poolAddress} for ${ticker} has no code after initialization`);
    const pool = await readPoolOn(CHAIN_ID, poolAddress);
    if (pool.token0.toLowerCase() !== token0.address.toLowerCase() ||
      pool.token1.toLowerCase() !== token1.address.toLowerCase() || pool.liquidity !== 0n) {
      throw new Error(`Unexpected pair or existing liquidity in the ${ticker} pool`);
    }
    const { tickLower, tickUpper } = fullRangeTicks(pool.tickSpacing);
    const amount0Desired = usdcIsToken0 ? liquidityMicroUsd : stockSeed;
    const amount1Desired = usdcIsToken0 ? stockSeed : liquidityMicroUsd;
    await send(`approve USDC ${ticker}`, settlement, settlementTokenAbi, "approve", [pm, liquidityMicroUsd]);
    await send(`approve t${ticker}`, stock, stockTokenAbi, "approve", [pm, stockSeed]);
    await send(`seed full-range liquidity ${ticker}`, pm, hydrexPositionManagerABI, "mint", [{
      token0: token0.address,
      token1: token1.address,
      deployer: zeroAddress,
      tickLower,
      tickUpper,
      amount0Desired,
      amount1Desired,
      amount0Min: 0n,
      amount1Min: 0n,
      recipient: relayer.address,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    }]);

    // Fund the keeper with stock and test USDC for alignment trades.
    if (keeperAddress && keeperMultiple > 0n) {
      await send(`keeper stock ${ticker}`, stock, stockTokenAbi, "transfer", [keeperAddress, stockSeed * keeperMultiple]);
      await send(`keeper USDC ${ticker}`, settlement, settlementTokenAbi, "transfer", [keeperAddress, liquidityMicroUsd * keeperMultiple]);
    }

    const stockCode = await rpcRequest<Hex>(endpoint.url, CHAIN_ID, "eth_getCode", [stock, "latest"]);
    contracts[entryName] = { address: stock, abiHash: sha256Hex(entryName).slice(0, 16), codeHash: sha256Hex(stockCode) };
    external[`HydrexPool_${ticker}`] = { address: poolAddress, codeHash: sha256Hex(poolCode) };
    saveManifest();
    console.log(`  ${ticker}: token ${stock} pool ${poolAddress}`);
  }

  if (!keeperAddress) {
    console.log("note: BASE_SEPOLIA_KEEPER_PRIVATE_KEY is not set; the keeper was not funded");
  }

  console.log(`manifest written to ${manifestFile}`);
  console.log(`networkId=${manifest.networkId} deployment=${deploymentId} catalogVersion=2 relayer=${relayer.address}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
