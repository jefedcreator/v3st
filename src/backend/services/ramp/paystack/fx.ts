import type { Address } from "viem";

import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { CHAINLINK_NGN_USD } from "@/backend/integrations/chainlink";
import { BASE_SEPOLIA_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { feedMirrorAbi } from "@/backend/services/onchain/abis";
import { publicClientOn } from "@/backend/services/onchain/chains";
import { rampContracts } from "@/backend/services/onchain/manifests";
import { ngnToUsd, usdToNgn, type Rate } from "@/utils/money";

import { ProviderError } from "../errors";
import { PAYOUT_FEE_KOBO, payInFeeKobo } from "../fees";
import { chainlinkSource } from "./chainlink-source";

export type PaystackFxObservation = {
  rate: Rate;
  source: {
    chainId: number;
    feedAddress: Address;
    roundId: bigint;
    observedAt: Date;
  };
};

export type PaystackFxQuote = PaystackFxObservation & {
  ngnAmount: bigint;
  usdAmount: bigint;
  feeNgn: bigint;
  expiresAt: Date;
};

export type ReadRampFxOptions = {
  maxAgeSeconds?: number;
  // Binding quotes on Base Sepolia re-read the round from Chainlink. A display-only
  // read may skip the extra source request.
  verifySource?: boolean;
};

// Chainlink NGN / USD answers US dollars per naira with `decimals` places. 100 kobo
// buy answer × 10^6 / 10^decimals micro-dollars, so the kobo : micro-dollar rate is
// (100 × 10^decimals) : (answer × 10^6). The vault prices with the same ratio.
export function rateFromNgnUsdAnswer(answer: bigint, decimals: number): Rate {
  return { kobo: 100n * 10n ** BigInt(decimals), microUsd: answer * 1_000_000n };
}

async function readMirror(chainId: number) {
  try {
    const { mirror } = rampContracts(chainId);
    const client = publicClientOn(chainId);
    const [decimals, description, sourceChainId, sourceFeed, round] = await Promise.all([
      client.readContract({ address: mirror, abi: feedMirrorAbi, functionName: "decimals" }),
      client.readContract({ address: mirror, abi: feedMirrorAbi, functionName: "description" }),
      client.readContract({ address: mirror, abi: feedMirrorAbi, functionName: "sourceChainId" }),
      client.readContract({ address: mirror, abi: feedMirrorAbi, functionName: "sourceFeed" }),
      client.readContract({ address: mirror, abi: feedMirrorAbi, functionName: "latestRoundData" }),
    ]);
    return { mirror, decimals, description, sourceChainId, sourceFeed, round };
  } catch {
    throw new ProviderError("transient", "FX_FEED_UNAVAILABLE");
  }
}

// Reads the customer network's mirror of Chainlink NGN / USD. The mirror must name
// the pinned Chainlink proxy as its source, and the observation must be complete,
// positive, not in the future and within the configured age.
export async function readRampFx(chainId: number, opts: ReadRampFxOptions = {}): Promise<PaystackFxObservation> {
  const maxAgeSeconds = opts.maxAgeSeconds ?? policy.paystack.fx.maxObservationAgeSeconds;
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
    throw new RangeError("FX max age must be a positive integer in seconds");
  }

  const feed = await readMirror(chainId);
  if (
    feed.description !== CHAINLINK_NGN_USD.description ||
    feed.decimals !== CHAINLINK_NGN_USD.decimals ||
    feed.sourceChainId !== BigInt(CHAINLINK_NGN_USD.chainId) ||
    feed.sourceFeed.toLowerCase() !== CHAINLINK_NGN_USD.proxy.toLowerCase()
  ) {
    throw new ProviderError("transient", "FX_FEED_IDENTITY_MISMATCH");
  }
  const [roundId, answer, startedAt, updatedAt, answeredInRound] = feed.round;
  if (roundId === 0n || startedAt === 0n || updatedAt < startedAt || answeredInRound < roundId || answer <= 0n) {
    throw new ProviderError("transient", "FX_INVALID_ROUND");
  }

  const observedAtMs = updatedAt * 1_000n;
  const nowMs = BigInt(now().getTime());
  if (observedAtMs > nowMs) {
    throw new ProviderError("transient", "FX_FUTURE_OBSERVATION");
  }
  if (nowMs - observedAtMs > BigInt(maxAgeSeconds) * 1_000n) {
    throw new ProviderError("transient", "FX_STALE_OBSERVATION");
  }

  if (chainId === BASE_SEPOLIA_CHAIN_ID && opts.verifySource !== false) {
    const source = await chainlinkSource().round(roundId);
    if (source.roundId !== roundId || source.answer !== answer ||
        source.startedAt !== startedAt || source.updatedAt !== updatedAt) {
      throw new ProviderError("transient", "FX_SOURCE_MISMATCH");
    }
  }

  return {
    rate: rateFromNgnUsdAnswer(answer, feed.decimals),
    source: { chainId, feedAddress: feed.mirror, roundId, observedAt: new Date(Number(observedAtMs)) },
  };
}

export async function quotePaystackPayIn(chainId: number, ngnAmount: bigint): Promise<PaystackFxQuote> {
  if (ngnAmount < policy.deposits.minKobo || ngnAmount > policy.deposits.maxKobo) {
    throw new ProviderError("rejected", "AMOUNT_OUT_OF_RANGE");
  }
  const fx = await readRampFx(chainId);
  const feeNgn = payInFeeKobo(ngnAmount);
  const usdAmount = ngnToUsd(ngnAmount - feeNgn, fx.rate, "floor");
  if (usdAmount <= 0n) {
    throw new ProviderError("rejected", "AMOUNT_OUT_OF_RANGE");
  }
  return {
    ...fx,
    ngnAmount,
    feeNgn,
    usdAmount,
    expiresAt: new Date(now().getTime() + policy.paystack.checkoutTtlMinutes * 60_000),
  };
}

export async function quotePaystackPayout(chainId: number, usdAmount: bigint): Promise<PaystackFxQuote> {
  const fx = await readRampFx(chainId);
  const ngnAmount = usdToNgn(usdAmount, fx.rate, "floor");
  if (ngnAmount <= PAYOUT_FEE_KOBO) {
    throw new ProviderError("rejected", "AMOUNT_OUT_OF_RANGE");
  }
  return {
    ...fx,
    ngnAmount,
    usdAmount,
    feeNgn: PAYOUT_FEE_KOBO,
    expiresAt: new Date(now().getTime() + policy.withdrawals.quoteTtlSeconds * 1_000),
  };
}
