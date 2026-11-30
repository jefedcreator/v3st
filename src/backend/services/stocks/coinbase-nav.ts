import { createPublicClient, http, parseAbi, type Address } from "viem";
import { base } from "viem/chains";

import { now } from "@/backend/clock";
import { chainlinkSourceRpcUrl } from "@/backend/integrations/chainlink";
import { assetKey } from "@/backend/services/onchain/types";

// Coinbase publishes these same NAV observations through its HTTP catalog.
// Source addresses come from Base's asset directory and Chainlink's Base feeds.
const feeds = {
  AAPL: { token: "0xb200000000000000000000C2e324d24d7eEcd1fb", proxy: "0x787f13dEa48Db0897CbCDD985de77809D837F988" },
  NVDA: { token: "0xb20000000000000000000078ee7ce2fE4908108C", proxy: "0x04689a41629776563E6822F76f2e57D148d28513" },
  TSLA: { token: "0xb2000000000000000000001e800a7f5189430cD0", proxy: "0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4" },
  MSFT: { token: "0xB200000000000000000000Ab99cFa739E253872B", proxy: "0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c" },
  AMZN: { token: "0xb200000000000000000000d9192b6B456483C2E8", proxy: "0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295" },
  GOOGL: { token: "0xb2000000000000000000002D0BA3164cc74f58B7", proxy: "0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2" },
  META: { token: "0xb2000000000000000000008bC8786B856E61707C", proxy: "0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D" },
  SPCX: { token: "0xb2000000000000000000007b9fcbd005511aCBd5", proxy: "0x6A634B235903C4ad6376892180d6fF8612e3Fa68" },
} satisfies Record<string, { token: Address; proxy: Address }>;

const navAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);
const tokenAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);

export type CoinbaseStockReference = {
  ticker: string;
  assetKey: string;
  referencePriceMicroUsd: bigint;
  referenceBasis: "token_nav";
  referenceAsOf: Date;
  multiplierWad: bigint;
};

export const coinbaseNav = {
  async read(tickers: readonly string[]): Promise<CoinbaseStockReference[]> {
    const selected = Object.entries(feeds).filter(([ticker]) => tickers.includes(ticker));
    if (selected.length === 0) return [];

    const client = createPublicClient({
      chain: base,
      transport: http(chainlinkSourceRpcUrl(), {
        timeout: 5_000,
        retryCount: 0,
        fetchOptions: { redirect: "error" },
      }),
    });
    const chainId = await client.getChainId().catch(() => {
      throw new Error("Stock NAV source is unavailable");
    });
    if (chainId !== base.id) {
      throw new Error("Stock NAV source must report Base mainnet");
    }
    const [rounds, scales, multipliers] = await Promise.all([
      client.multicall({
        contracts: selected.map(([, { proxy }]) => ({
          address: proxy, abi: navAbi, functionName: "latestRoundData" as const,
        })),
      }),
      client.multicall({
        contracts: selected.map(([, { proxy }]) => ({
          address: proxy, abi: navAbi, functionName: "decimals" as const,
        })),
      }),
      client.multicall({
        contracts: selected.map(([, { token }]) => ({
          address: token, abi: tokenAbi, functionName: "uiMultiplier",
        })),
      }),
    ]).catch(() => {
      throw new Error("Stock NAV source is unavailable");
    });

    const maxTime = BigInt(now().getTime());
    return selected.flatMap<CoinbaseStockReference>(([ticker, { token }], index) => {
      const round = rounds[index];
      const scale = scales[index];
      const multiplier = multipliers[index];
      if (round?.status !== "success" || scale?.status !== "success" || multiplier?.status !== "success") return [];
      const [id, answer, startedAt, updatedAt, answeredInRound] = round.result;
      const updatedAtMs = updatedAt * 1_000n;
      if (
        id === 0n || answer <= 0n || startedAt === 0n || updatedAt < startedAt ||
        answeredInRound < id || updatedAtMs > maxTime ||
        scale.result !== 8 || multiplier.result <= 0n
      ) return [];

      const referencePriceMicroUsd = (answer * 1_000_000n) / 10n ** BigInt(scale.result);
      if (referencePriceMicroUsd === 0n) return [];
      return [{
        ticker,
        assetKey: assetKey("base", base.id, token.toLowerCase()),
        referencePriceMicroUsd,
        referenceBasis: "token_nav",
        referenceAsOf: new Date(Number(updatedAtMs)),
        multiplierWad: multiplier.result,
      }];
    });
  },
};
