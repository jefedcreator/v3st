import type { Address } from "viem";

import { BASE_MAINNET_CHAIN_ID } from "./onchain-policy";

// Chainlink NGN / USD (US dollars per naira) on Base mainnet. Verified on
// 2026-11-24 against Chainlink's Base feed directory and on chain: description
// "NGN / USD", 8 decimals. Chainlink publishes no NGN feed on Base Sepolia, so the
// test networks read a mirror of this feed (contracts/testnet/NgnUsdFeedMirror.sol).
export const CHAINLINK_NGN_USD = {
  chainId: BASE_MAINNET_CHAIN_ID,
  proxy: "0xdfbb5Cbc88E382de007bfe6CE99C388176ED80aD" as Address,
  description: "NGN / USD",
  decimals: 8,
} as const;

export const CHAINLINK_SOURCE_DEFAULT_RPC = "https://mainnet.base.org";

export class ChainlinkSourcePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainlinkSourcePolicyError";
  }
}

// The source chain is read with eth_call only, against the pinned proxy only. No
// signer or wallet client exists for it, and assertChainIdAllowed still rejects
// mainnet for every execution path.
export function chainlinkSourceRpcUrl(configured: string | undefined = process.env.CHAINLINK_SOURCE_RPC_URL): string {
  const url = configured && configured.length > 0 ? configured : CHAINLINK_SOURCE_DEFAULT_RPC;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ChainlinkSourcePolicyError("CHAINLINK_SOURCE_RPC_URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ChainlinkSourcePolicyError("CHAINLINK_SOURCE_RPC_URL must use https");
  }
  return url;
}
