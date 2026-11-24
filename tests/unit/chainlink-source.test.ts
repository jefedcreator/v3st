import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";

import { CHAINLINK_NGN_USD, chainlinkSourceRpcUrl } from "@/backend/integrations/chainlink";
import { createChainlinkSource } from "@/backend/services/ramp/paystack/chainlink-source";

const abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const ROUND = 36_893_488_147_419_109_697n;
const round = [ROUND, 73_232n, 1_795_543_398n, 1_795_543_410n, ROUND] as const;

type Node = { chainId?: Hex; description?: string; decimals?: number };

function node(overrides: Node = {}) {
  const calls: { method: string; to?: string; functionName?: string; args?: readonly unknown[] }[] = [];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(init.body as string) as { id: number; method: string; params: [{ to: string; data: Hex }] };
    if (request.method === "eth_chainId") {
      calls.push({ method: "eth_chainId" });
      return Response.json({ jsonrpc: "2.0", id: request.id, result: overrides.chainId ?? "0x2105" });
    }
    const { to, data } = request.params[0];
    const decoded = decodeFunctionData({ abi, data });
    calls.push({ method: request.method, to, functionName: decoded.functionName, args: decoded.args });
    let result: Hex;
    if (decoded.functionName === "description") {
      result = encodeFunctionResult({ abi, functionName: "description", result: overrides.description ?? "NGN / USD" });
    } else if (decoded.functionName === "decimals") {
      result = encodeFunctionResult({ abi, functionName: "decimals", result: overrides.decimals ?? 8 });
    } else {
      result = encodeAbiParameters(
        [{ type: "uint80" }, { type: "int256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint80" }],
        round,
      );
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  return { fetch, calls };
}

describe("Chainlink NGN / USD source", () => {
  it("reads the pinned proxy after verifying chain and identity", async () => {
    const { fetch, calls } = node();
    const source = createChainlinkSource({ rpcUrl: "https://rpc.example", fetch });

    await expect(source.latestRound()).resolves.toEqual({
      roundId: ROUND, answer: 73_232n, startedAt: 1_795_543_398n, updatedAt: 1_795_543_410n, answeredInRound: ROUND,
    });
    await source.round(ROUND);

    expect(calls[0]).toEqual({ method: "eth_chainId" });
    for (const call of calls.slice(1)) {
      expect(call.method).toBe("eth_call");
      expect(call.to).toBe(CHAINLINK_NGN_USD.proxy);
    }
    expect(calls.filter((call) => call.method === "eth_chainId")).toHaveLength(1);
    expect(calls.at(-1)).toMatchObject({ functionName: "getRoundData", args: [ROUND] });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://rpc.example");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
  });

  it("refuses a node on another chain", async () => {
    const { fetch, calls } = node({ chainId: "0x14a34" });
    const source = createChainlinkSource({ rpcUrl: "https://rpc.example", fetch });
    await expect(source.latestRound()).rejects.toMatchObject({ code: "FX_SOURCE_WRONG_CHAIN" });
    expect(calls.some((call) => call.method === "eth_call")).toBe(false);
  });

  it.each([
    { label: "the inverse pair", overrides: { description: "USD / NGN" } },
    { label: "other decimals", overrides: { decimals: 18 } },
  ])("refuses a proxy describing $label", async ({ overrides }) => {
    const { fetch, calls } = node(overrides);
    const source = createChainlinkSource({ rpcUrl: "https://rpc.example", fetch });
    await expect(source.latestRound()).rejects.toMatchObject({ code: "FX_SOURCE_IDENTITY_MISMATCH" });
    expect(calls.some((call) => call.functionName === "latestRoundData")).toBe(false);
  });

  it("reports an unreachable or malformed node as transient", async () => {
    const down = createChainlinkSource({
      rpcUrl: "https://rpc.example", fetch: vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    });
    await expect(down.latestRound()).rejects.toMatchObject({ kind: "transient", code: "FX_SOURCE_UNAVAILABLE" });

    const malformed = createChainlinkSource({
      rpcUrl: "https://rpc.example",
      fetch: vi.fn().mockResolvedValue(Response.json({ jsonrpc: "2.0", id: 1, error: { message: "nope" } })),
    });
    await expect(malformed.latestRound()).rejects.toMatchObject({ kind: "transient", code: "FX_SOURCE_INVALID" });
  });

  it("requires an https endpoint and defaults to the public Base RPC", () => {
    expect(() => chainlinkSourceRpcUrl("http://rpc.example")).toThrow("https");
    expect(() => chainlinkSourceRpcUrl("not a url")).toThrow("valid URL");
    expect(chainlinkSourceRpcUrl("")).toBe("https://mainnet.base.org");
  });
});
