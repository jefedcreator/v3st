import { parseAbi, type Address } from "viem";

import { publicClientOn } from "@/backend/services/onchain/chains";
import type { NetworkManifest } from "@/backend/services/onchain/manifests";
import type { Strategy } from "@/server/prisma";

// Read-only surface of a Hydrex (Algebra-style) pool. The shape is verified live once
// against the deployed pool (see scripts/sepolia-deploy.ts); do not guess another
// signature if globalState reverts or returns a different shape.
export const algebraPoolAbi = parseAbi([
  "function globalState() view returns (uint160 price, int24 tick, uint16 lastFee, uint8 pluginConfig, uint16 communityFee, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function tickSpacing() view returns (int24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

export type PoolState = {
  address: Address;
  token0: Address;
  token1: Address;
  sqrtPriceX96: bigint;
  tick: number;
  feePips: number;
  liquidity: bigint;
  tickSpacing: number;
};

export function hydrexPoolForPair(manifest: NetworkManifest, tokenA: string, tokenB: string): Address | undefined {
  const settlement = manifest.contracts.TestSettlementToken?.address.toLowerCase();
  const first = tokenA.toLowerCase();
  const second = tokenB.toLowerCase();
  if (first === second || (first !== settlement && second !== settlement)) return undefined;
  const stock = first === settlement ? second : first;
  const entry = Object.entries(manifest.contracts).find(([name, contract]) =>
    name.startsWith("StockToken") && contract.address.toLowerCase() === stock,
  );
  return entry ? manifest.external[entry[0].replace(/^StockToken/, "HydrexPool")]?.address : undefined;
}

export function hydrexStrategyDeployment(
  manifest: NetworkManifest,
  strategy: Pick<Strategy, "inputAssets" | "provenance">,
): { pool: Address; positionManager: Address; inputAssets: [string, string] } | null {
  const provenance = strategy.provenance;
  const positionManager = manifest.external.HydrexPositionManager?.address;
  if (
    !provenance || typeof provenance !== "object" || Array.isArray(provenance) ||
    provenance.kind !== "hydrex_nft" || provenance.chainId !== manifest.chainId ||
    typeof provenance.pool !== "string" || typeof provenance.positionManager !== "string" ||
    provenance.positionManager.toLowerCase() !== positionManager?.toLowerCase()
  ) return null;
  const assets = strategy.inputAssets;
  if (!Array.isArray(assets) || assets.length !== 2) return null;
  const [first, second] = assets;
  if (typeof first !== "string" || typeof second !== "string") return null;
  const prefix = `basesepolia:${manifest.chainId}:`;
  if (!first.startsWith(prefix) || !second.startsWith(prefix)) return null;
  const pool = hydrexPoolForPair(manifest, first.slice(prefix.length), second.slice(prefix.length));
  if (pool?.toLowerCase() !== provenance.pool.toLowerCase()) return null;
  return { pool, positionManager, inputAssets: [first, second] };
}

let poolReaderOverride: typeof readPool | null = null;

export function __setPoolReaderForTests(fn: typeof readPool | null): void {
  poolReaderOverride = fn;
}

export async function readPoolOn(chainId: number, pool: Address): Promise<PoolState> {
  if (poolReaderOverride) return poolReaderOverride(chainId, pool);
  return readPool(chainId, pool);
}

export async function readPool(chainId: number, pool: Address): Promise<PoolState> {
  const client = publicClientOn(chainId);
  const [globalState, liquidity, tickSpacing, token0, token1] = await Promise.all([
    client.readContract({ address: pool, abi: algebraPoolAbi, functionName: "globalState" }),
    client.readContract({ address: pool, abi: algebraPoolAbi, functionName: "liquidity" }),
    client.readContract({ address: pool, abi: algebraPoolAbi, functionName: "tickSpacing" }),
    client.readContract({ address: pool, abi: algebraPoolAbi, functionName: "token0" }),
    client.readContract({ address: pool, abi: algebraPoolAbi, functionName: "token1" }),
  ]);
  return {
    address: pool,
    token0,
    token1,
    sqrtPriceX96: globalState[0],
    tick: globalState[1],
    feePips: globalState[2],
    liquidity,
    tickSpacing,
  };
}

const Q96 = 2n ** 96n;

// Constant-product quote net of the pool fee, on virtual reserves derived from the
// Algebra-style state. All division floors on bigint.
export function quoteExactIn(
  state: PoolState,
  tokenIn: Address,
  amountIn: bigint,
): { amountOut: bigint; priceImpactBps: number } {
  const tokenInLower = tokenIn.toLowerCase();
  const isToken0 = tokenInLower === state.token0.toLowerCase();
  if (!isToken0 && tokenInLower !== state.token1.toLowerCase()) {
    throw new Error(`Token ${tokenIn} is not in pool ${state.address}`);
  }
  const reserve0 = (state.liquidity * Q96) / state.sqrtPriceX96;
  const reserve1 = (state.liquidity * state.sqrtPriceX96) / Q96;
  const reserveIn = isToken0 ? reserve0 : reserve1;
  const reserveOut = isToken0 ? reserve1 : reserve0;
  const amountInAfterFee = (amountIn * BigInt(1_000_000 - state.feePips)) / 1_000_000n;
  const amountOut = (reserveOut * amountInAfterFee) / (reserveIn + amountInAfterFee);
  const priceImpactBps = Number((amountInAfterFee * 10_000n) / (reserveIn + amountInAfterFee));
  return { amountOut, priceImpactBps };
}

// Algebra's usable tick range is [-887272, 887272]; align to the pool's spacing and
// stay symmetric around zero for a full-range position.
export function fullRangeTicks(tickSpacing: number): { tickLower: number; tickUpper: number } {
  const maxTick = Math.floor(887_272 / tickSpacing) * tickSpacing;
  return { tickLower: -maxTick, tickUpper: maxTick };
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

// floor(sqrt(num / den) * 2^96), where num/den is the Algebra pool price: raw token1
// per raw token0 (the same convention readPool's virtual reserves assume). The plan
// named these parameters token0PerToken1; that was the inverse of Algebra's price.
export function sqrtPriceX96For(token1PerToken0Num: bigint, token1PerToken0Den: bigint): bigint {
  if (token1PerToken0Num < 0n || token1PerToken0Den <= 0n) throw new Error("Invalid price ratio");
  return isqrt((token1PerToken0Num << 192n) / token1PerToken0Den);
}
