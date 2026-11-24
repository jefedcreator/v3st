import { parseAbi, type Address } from "viem";

import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { TESTNET_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { ANVIL_USD_NGN_FEED_DECIMALS } from "@/backend/services/onchain/anvil-fx-fixture";
import { publicClientOn } from "@/backend/services/onchain/chains";
import { anvilUsdNgnFeedAddress } from "@/backend/services/onchain/manifests";
import { ngnToUsd, usdToNgn, type Rate } from "@/utils/money";

import { ProviderError } from "../errors";
import { PAYOUT_FEE_KOBO, payInFeeKobo } from "../fees";

const usdNgnFeedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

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

async function readAnvilRound() {
  try {
    const feedAddress = anvilUsdNgnFeedAddress();
    const client = publicClientOn(TESTNET_CHAIN_ID);
    const [decimals, round] = await Promise.all([
      client.readContract({ address: feedAddress, abi: usdNgnFeedAbi, functionName: "decimals" }),
      client.readContract({ address: feedAddress, abi: usdNgnFeedAbi, functionName: "latestRoundData" }),
    ]);
    return { feedAddress, decimals, round };
  } catch {
    throw new ProviderError("transient", "FX_FEED_UNAVAILABLE");
  }
}

export async function readAnvilUsdNgnFx(maxAgeSeconds: number): Promise<PaystackFxObservation> {
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
    throw new RangeError("FX max age must be a positive integer in seconds");
  }

  const { feedAddress, decimals, round } = await readAnvilRound();
  const [roundId, answer, startedAt, updatedAt, answeredInRound] = round;
  if (decimals !== ANVIL_USD_NGN_FEED_DECIMALS) {
    throw new ProviderError("transient", "FX_UNEXPECTED_DECIMALS");
  }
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

  return {
    rate: { kobo: answer * 100n, microUsd: 10n ** BigInt(decimals) * 1_000_000n },
    source: { chainId: TESTNET_CHAIN_ID, feedAddress, roundId, observedAt: new Date(Number(observedAtMs)) },
  };
}

export async function quoteAnvilPaystackPayIn(ngnAmount: bigint, maxAgeSeconds: number): Promise<PaystackFxQuote> {
  if (ngnAmount < policy.deposits.minKobo || ngnAmount > policy.deposits.maxKobo) {
    throw new ProviderError("rejected", "AMOUNT_OUT_OF_RANGE");
  }
  const fx = await readAnvilUsdNgnFx(maxAgeSeconds);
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
    expiresAt: new Date(now().getTime() + policy.sim.yellowcard.collectionTtlMinutes * 60_000),
  };
}

export async function quoteAnvilPaystackPayout(usdAmount: bigint, maxAgeSeconds: number): Promise<PaystackFxQuote> {
  const fx = await readAnvilUsdNgnFx(maxAgeSeconds);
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
