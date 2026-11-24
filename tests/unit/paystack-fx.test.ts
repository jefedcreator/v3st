import { beforeEach, describe, expect, it, vi } from "vitest";

import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { anvilUsdNgnFeedAddress } from "@/backend/services/onchain/manifests";
import { PAYOUT_FEE_KOBO, payInFeeKobo } from "@/backend/services/ramp/fees";
import {
  quoteAnvilPaystackPayIn,
  quoteAnvilPaystackPayout,
  readAnvilUsdNgnFx,
} from "@/backend/services/ramp/paystack/fx";
import { ngnToUsd, usdToNgn } from "@/utils/money";

const { readContract } = vi.hoisted(() => ({ readContract: vi.fn() }));
vi.mock("@/backend/services/onchain/chains", () => ({
  publicClientOn: () => ({ readContract }),
}));
vi.mock("@/backend/services/onchain/manifests", () => ({
  anvilUsdNgnFeedAddress: vi.fn(),
}));
vi.mock("@/backend/clock", () => ({ now: vi.fn() }));

const feedAddress = "0x0000000000000000000000000000000000000001";
const timestamp = 1_800_000_000n;
const at = new Date(Number(timestamp) * 1_000);
const answer = 150_000_000_000n;
const maxAgeSeconds = 60;
type Round = [bigint, bigint, bigint, bigint, bigint];

function mockFeed(round: Round = [7n, answer, timestamp, timestamp, 7n], decimals = 8) {
  readContract.mockImplementation(async ({ functionName }) => {
    if (functionName === "decimals") return decimals;
    if (functionName === "latestRoundData") return round;
    throw new Error(`Unexpected feed call: ${functionName}`);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(now).mockReturnValue(at);
  vi.mocked(anvilUsdNgnFeedAddress).mockReturnValue(feedAddress);
  mockFeed();
});

describe("Paystack Anvil FX", () => {
  it("reads both feed methods and returns the exact rate and source", async () => {
    const fx = await readAnvilUsdNgnFx(maxAgeSeconds);

    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: feedAddress, functionName: "decimals" }));
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: feedAddress, functionName: "latestRoundData" }));
    expect(fx).toEqual({
      rate: { kobo: 15_000_000_000_000n, microUsd: 100_000_000_000_000n },
      source: { chainId: 31337, feedAddress, roundId: 7n, observedAt: at },
    });
    expect(ngnToUsd(150_000n, fx.rate, "floor")).toBe(1_000_000n);
    expect(usdToNgn(1_001n, fx.rate, "floor")).toBe(150n);
  });

  it("applies the existing pay-in fee before converting and returns the expiry and source", async () => {
    const grossKobo = 150_000n;
    const quote = await quoteAnvilPaystackPayIn(grossKobo, maxAgeSeconds);

    expect(quote.ngnAmount).toBe(grossKobo);
    expect(quote.feeNgn).toBe(payInFeeKobo(grossKobo));
    expect(quote.usdAmount).toBe(ngnToUsd(grossKobo - quote.feeNgn, quote.rate, "floor"));
    expect(quote.expiresAt.getTime()).toBe(at.getTime() + policy.sim.yellowcard.collectionTtlMinutes * 60_000);
    expect(quote.source.roundId).toBe(7n);
  });

  it("rejects an in-range pay-in when the converted amount rounds down to zero", async () => {
    mockFeed([7n, 1_000_000_000_000_000_000n, timestamp, timestamp, 7n]);

    await expect(quoteAnvilPaystackPayIn(policy.deposits.minKobo, maxAgeSeconds)).rejects.toMatchObject({
      kind: "rejected",
      code: "AMOUNT_OUT_OF_RANGE",
    });
  });

  it("floors a payout to gross kobo and records the fee separately", async () => {
    const quote = await quoteAnvilPaystackPayout(1_000_001n, maxAgeSeconds);

    expect(quote.usdAmount).toBe(1_000_001n);
    expect(quote.ngnAmount).toBe(150_000n);
    expect(quote.feeNgn).toBe(PAYOUT_FEE_KOBO);
    expect(quote.expiresAt.getTime()).toBe(at.getTime() + policy.withdrawals.quoteTtlSeconds * 1_000);
  });

  it("rejects an absent feed manifest entry", async () => {
    vi.mocked(anvilUsdNgnFeedAddress).mockImplementation(() => { throw new Error("No feed"); });
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).rejects.toThrow("FX_FEED_UNAVAILABLE");
    expect(readContract).not.toHaveBeenCalled();
  });

  it("rejects a feed with no published round", async () => {
    readContract.mockResolvedValueOnce(8).mockRejectedValueOnce(new Error("No data present"));
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).rejects.toThrow("FX_FEED_UNAVAILABLE");
  });

  it("rejects unexpected decimals", async () => {
    mockFeed(undefined, 6);
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).rejects.toThrow("FX_UNEXPECTED_DECIMALS");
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
    mockFeed(round);
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).rejects.toThrow("FX_INVALID_ROUND");
  });

  it("rejects a stale observation but accepts one at the maximum age", async () => {
    const oldest = timestamp - BigInt(maxAgeSeconds);
    mockFeed([7n, answer, oldest, oldest, 7n]);
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).resolves.toMatchObject({ source: { roundId: 7n } });

    mockFeed([7n, answer, oldest - 1n, oldest - 1n, 7n]);
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).rejects.toThrow("FX_STALE_OBSERVATION");
  });

  it("rejects a future observation", async () => {
    mockFeed([7n, answer, timestamp, timestamp + 1n, 7n]);
    await expect(readAnvilUsdNgnFx(maxAgeSeconds)).rejects.toThrow("FX_FUTURE_OBSERVATION");
  });
});
