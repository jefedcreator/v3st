import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import { z } from "zod";

import { CHAINLINK_NGN_USD, chainlinkSourceRpcUrl } from "@/backend/integrations/chainlink";

import { ProviderError } from "../errors";

const sourceAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const rpcResponseSchema = z.object({ result: z.string().regex(/^0x[0-9a-fA-F]*$/) });

export type SourceRound = {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
};

export type ChainlinkSource = {
  latestRound(): Promise<SourceRound>;
  round(roundId: bigint): Promise<SourceRound>;
};

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function toRound(values: readonly [bigint, bigint, bigint, bigint, bigint]): SourceRound {
  const [roundId, answer, startedAt, updatedAt, answeredInRound] = values;
  return { roundId, answer, startedAt, updatedAt, answeredInRound };
}

// Reads the pinned Chainlink proxy with eth_call only. The endpoint must answer as
// the source chain, and the proxy must describe itself as the expected feed,
// before any round is trusted.
export function createChainlinkSource(opts: { rpcUrl?: string; fetch?: FetchLike; timeoutMs?: number } = {}): ChainlinkSource {
  const url = chainlinkSourceRpcUrl(opts.rpcUrl);
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let requestId = 0;
  let verified: Promise<void> | null = null;

  async function rpc(method: "eth_chainId" | "eth_call", params: unknown[]): Promise<Hex> {
    requestId += 1;
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ProviderError("transient", "FX_SOURCE_UNAVAILABLE");
    }
    if (!response.ok) throw new ProviderError("transient", "FX_SOURCE_UNAVAILABLE");
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ProviderError("transient", "FX_SOURCE_INVALID");
    }
    const parsed = rpcResponseSchema.safeParse(body);
    if (!parsed.success) throw new ProviderError("transient", "FX_SOURCE_INVALID");
    return parsed.data.result as Hex;
  }

  function call(data: Hex): Promise<Hex> {
    return rpc("eth_call", [{ to: CHAINLINK_NGN_USD.proxy, data }, "latest"]);
  }

  async function verify(): Promise<void> {
    const chainId = await rpc("eth_chainId", []);
    if (BigInt(chainId) !== BigInt(CHAINLINK_NGN_USD.chainId)) {
      throw new ProviderError("transient", "FX_SOURCE_WRONG_CHAIN");
    }
    try {
      const [description, decimals] = await Promise.all([
        call(encodeFunctionData({ abi: sourceAbi, functionName: "description" })).then((data) =>
          decodeFunctionResult({ abi: sourceAbi, functionName: "description", data })),
        call(encodeFunctionData({ abi: sourceAbi, functionName: "decimals" })).then((data) =>
          decodeFunctionResult({ abi: sourceAbi, functionName: "decimals", data })),
      ]);
      if (description !== CHAINLINK_NGN_USD.description || decimals !== CHAINLINK_NGN_USD.decimals) {
        throw new ProviderError("transient", "FX_SOURCE_IDENTITY_MISMATCH");
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("transient", "FX_SOURCE_INVALID");
    }
  }

  function ensureVerified(): Promise<void> {
    verified ??= verify().catch((error: unknown) => {
      verified = null;
      throw error;
    });
    return verified;
  }

  async function decodeRound(data: Hex, functionName: "latestRoundData" | "getRoundData"): Promise<SourceRound> {
    try {
      return toRound(decodeFunctionResult({ abi: sourceAbi, functionName, data }));
    } catch {
      throw new ProviderError("transient", "FX_SOURCE_INVALID");
    }
  }

  return {
    async latestRound() {
      await ensureVerified();
      const data = await call(encodeFunctionData({ abi: sourceAbi, functionName: "latestRoundData" }));
      return decodeRound(data, "latestRoundData");
    },
    async round(roundId) {
      await ensureVerified();
      const data = await call(encodeFunctionData({ abi: sourceAbi, functionName: "getRoundData", args: [roundId] }));
      return decodeRound(data, "getRoundData");
    },
  };
}

let shared: ChainlinkSource | null = null;

export function chainlinkSource(): ChainlinkSource {
  shared ??= createChainlinkSource();
  return shared;
}

export function __setChainlinkSourceForTests(source: ChainlinkSource | null): void {
  shared = source;
}
