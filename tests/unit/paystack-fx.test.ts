import { beforeEach, describe, expect, it, vi } from "vitest";

import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { CHAINLINK_NGN_USD } from "@/backend/integrations/chainlink";
import { rampContracts } from "@/backend/services/onchain/manifests";
import { PAYOUT_FEE_KOBO, payInFeeKobo } from "@/backend/services/ramp/fees";
import { chainlinkSource } from "@/backend/services/ramp/paystack/chainlink-source";
import {
  quotePaystackPayIn,
  quotePaystackPayout,
  rateFromNgnUsdAnswer,
  readRampFx,
} from "@/backend/services/ramp/paystack/fx";
import { ngnToUsd, usdToNgn } from "@/utils/money";

const { readContract, sourceRound } = vi.hoisted(() => ({ readContract: vi.fn(), sourceRound: vi.fn() }));
vi.mock("@/backend/services/onchain/chains", () => ({
  publicClientOn: () => ({ readContract }),
}));
vi.mock("@/backend/services/onchain/manifests", () => ({
  rampContracts: vi.fn(),
}));
vi.mock("@/backend/services/ramp/paystack/chainlink-source", () => ({
  chainlinkSource: vi.fn(),
}));
vi.mock("@/backend/clock", () => ({ now: vi.fn() }));

const LOCAL = 31337;
const SEPOLIA = 84532;
const mirror = "0x0000000000000000000000000000000000000001";
const timestamp = 1_800_000_000n;
const at = new Date(Number(timestamp) * 1_000);
// 62,500 at 8 decimals is $0.000625 per naira: N1,600 per test dollar.
const answer = 62_500n;
const maxAgeSeconds = policy.paystack.fx.maxObservationAgeSeconds;
type Round = [bigint, bigint, bigint, bigint, bigint];

type Feed = {
  round?: Round;
  decimals?: number;
  description?: string;
  sourceChainId?: bigint;
  sourceFeed?: string;
};

function mockFeed(feed: Feed = {}) {
  const values: Record<string, unknown> = {
    decimals: feed.decimals ?? 8,
    description: feed.description ?? "NGN / USD",
    sourceChainId: feed.sourceChainId ?? 8453n,
    sourceFeed: feed.sourceFeed ?? CHAINLINK_NGN_USD.proxy,
    latestRoundData: feed.round ?? [7n, answer, timestamp, timestamp, 7n],
  };
  readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
    if (!(functionName in values)) throw new Error(`Unexpected feed call: ${functionName}`);
    return values[functionName];
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(now).mockReturnValue(at);
  vi.mocked(rampContracts).mockReturnValue({
    deploymentId: "dep", mirror, vault: "0x0000000000000000000000000000000000000002",
    token: "0x0000000000000000000000000000000000000003",
  });
  vi.mocked(chainlinkSource).mockReturnValue({ latestRound: vi.fn(), round: sourceRound });
  mockFeed();
});

describe("Paystack NGN / USD quotes", () => {
  it("inverts the dollars-per-naira answer into the kobo : micro-dollar rate", async () => {
    const fx = await readRampFx(LOCAL);

    expect(fx).toEqual({
      rate: { kobo: 10_000_000_000n, microUsd: 62_500_000_000n },
      source: { chainId: LOCAL, feedAddress: mirror, roundId: 7n, observedAt: at },
    });
    expect(ngnToUsd(160_000n, fx.rate, "floor")).toBe(1_000_000n);
    expect(usdToNgn(1_001n, fx.rate, "floor")).toBe(160n);
    expect(sourceRound).not.toHaveBeenCalled();
  });

  it("prices the live Chainlink observation at N1,365.52 per dollar", () => {
    const rate = rateFromNgnUsdAnswer(73_232n, 8);
    expect(usdToNgn(1_000_000n, rate, "floor")).toBe(136_552n);
    expect(ngnToUsd(136_553n, rate, "floor")).toBe(1_000_004n);
  });

  it("applies the existing pay-in fee before converting and returns the expiry and source", async () => {
    const grossKobo = 160_000n;
    const quote = await quotePaystackPayIn(LOCAL, grossKobo);

    expect(quote.ngnAmount).toBe(grossKobo);
    expect(quote.feeNgn).toBe(payInFeeKobo(grossKobo));
    expect(quote.usdAmount).toBe(ngnToUsd(grossKobo - quote.feeNgn, quote.rate, "floor"));
    expect(quote.expiresAt.getTime()).toBe(at.getTime() + policy.paystack.checkoutTtlMinutes * 60_000);
    expect(quote.source.roundId).toBe(7n);
  });

  it("rejects a pay-in outside the deposit range before reading the feed", async () => {
    for (const amount of [policy.deposits.minKobo - 1n, policy.deposits.maxKobo + 1n]) {
      await expect(quotePaystackPayIn(LOCAL, amount)).rejects.toMatchObject({
        kind: "rejected",
        code: "AMOUNT_OUT_OF_RANGE",
      });
    }
    expect(readContract).not.toHaveBeenCalled();
  });

  it("issues a positive amount even at the smallest possible answer", async () => {
    mockFeed({ round: [7n, 1n, timestamp, timestamp, 7n] });
    const quote = await quotePaystackPayIn(LOCAL, policy.deposits.minKobo);
    expect(quote.usdAmount).toBe(ngnToUsd(policy.deposits.minKobo - quote.feeNgn, quote.rate, "floor"));
    expect(quote.usdAmount > 0n).toBe(true);
  });

  it("floors a payout to gross kobo and records the fee separately", async () => {
    const quote = await quotePaystackPayout(LOCAL, 1_000_001n);

    expect(quote.usdAmount).toBe(1_000_001n);
    expect(quote.ngnAmount).toBe(160_000n);
    expect(quote.feeNgn).toBe(PAYOUT_FEE_KOBO);
    expect(quote.expiresAt.getTime()).toBe(at.getTime() + policy.withdrawals.quoteTtlSeconds * 1_000);
  });

  it("rejects a network without ramp contracts", async () => {
    vi.mocked(rampContracts).mockImplementation(() => { throw new Error("No ramp"); });
    await expect(readRampFx(LOCAL)).rejects.toThrow("FX_FEED_UNAVAILABLE");
    expect(readContract).not.toHaveBeenCalled();
  });

  it("rejects a mirror with no relayed round", async () => {
    readContract.mockRejectedValue(new Error("No data present"));
    await expect(readRampFx(LOCAL)).rejects.toThrow("FX_FEED_UNAVAILABLE");
  });

  const wrongIdentities: { description: string; feed: Feed }[] = [
    { description: "the inverse pair", feed: { description: "USD / NGN" } },
    { description: "unexpected decimals", feed: { decimals: 6 } },
    { description: "another source chain", feed: { sourceChainId: 84532n } },
    { description: "another source feed", feed: { sourceFeed: "0x0000000000000000000000000000000000000bad" } },
  ];

  it.each(wrongIdentities)("rejects a mirror of $description", async ({ feed }) => {
    mockFeed(feed);
    await expect(readRampFx(LOCAL)).rejects.toThrow("FX_FEED_IDENTITY_MISMATCH");
  });

  const invalidRounds: { description: string; round: Round }[] = [
    { description: "missing round ID", round: [0n, answer, timestamp, timestamp, 0n] },
    { description: "missing start", round: [7n, answer, 0n, timestamp, 7n] },
    { description: "missing observation", round: [7n, answer, timestamp, 0n, 7n] },
    { description: "observation before round start", round: [7n, answer, timestamp, timestamp - 1n, 7n] },
    { description: "answer carried over from an earlier round", round: [7n, answer, timestamp, timestamp, 6n] },
    { description: "zero answer", round: [7n, 0n, timestamp, timestamp, 7n] },
    { description: "negative answer", round: [7n, -1n, timestamp, timestamp, 7n] },
  ];

  it.each(invalidRounds)("rejects $description", async ({ round }) => {
    mockFeed({ round });
    await expect(readRampFx(LOCAL)).rejects.toThrow("FX_INVALID_ROUND");
  });

  it("accepts an observation at the 24-hour limit and rejects an older one", async () => {
    expect(maxAgeSeconds).toBe(86_400);
    const oldest = timestamp - BigInt(maxAgeSeconds);
    mockFeed({ round: [7n, answer, oldest, oldest, 7n] });
    await expect(readRampFx(LOCAL)).resolves.toMatchObject({ source: { roundId: 7n } });

    mockFeed({ round: [7n, answer, oldest - 1n, oldest - 1n, 7n] });
    await expect(readRampFx(LOCAL)).rejects.toThrow("FX_STALE_OBSERVATION");
  });

  it("rejects a future observation", async () => {
    mockFeed({ round: [7n, answer, timestamp, timestamp + 1n, 7n] });
    await expect(readRampFx(LOCAL)).rejects.toThrow("FX_FUTURE_OBSERVATION");
  });
});

describe("Paystack quotes on Base Sepolia", () => {
  const source = { roundId: 7n, answer, startedAt: timestamp, updatedAt: timestamp, answeredInRound: 7n };

  it("cross-checks the mirrored round against Chainlink", async () => {
    sourceRound.mockResolvedValue(source);
    const fx = await readRampFx(SEPOLIA);
    expect(sourceRound).toHaveBeenCalledWith(7n);
    expect(fx.source.chainId).toBe(SEPOLIA);
  });

  it.each([
    { field: "answer", round: { ...source, answer: answer + 1n } },
    { field: "start", round: { ...source, startedAt: timestamp - 1n } },
    { field: "observation", round: { ...source, updatedAt: timestamp - 1n } },
  ])("fails closed when the source $field differs", async ({ round }) => {
    sourceRound.mockResolvedValue(round);
    await expect(readRampFx(SEPOLIA)).rejects.toThrow("FX_SOURCE_MISMATCH");
  });

  it("fails closed when Chainlink is unreachable", async () => {
    sourceRound.mockRejectedValue(new Error("FX_SOURCE_UNAVAILABLE"));
    await expect(readRampFx(SEPOLIA)).rejects.toThrow("FX_SOURCE_UNAVAILABLE");
  });

  it("lets a display-only read skip the source request", async () => {
    await expect(readRampFx(SEPOLIA, { verifySource: false })).resolves.toMatchObject({ source: { roundId: 7n } });
    expect(sourceRound).not.toHaveBeenCalled();
  });
});
