import { expect, it } from "vitest";
import { parseAbi } from "viem";

import { anvilUsdNgnFeedAddress } from "@/backend/services/onchain/manifests";
import { publicClientFor } from "@/backend/services/onchain/testnet";
import { readAnvilUsdNgnFx } from "@/backend/services/ramp/paystack/fx";
import { ngnToUsd } from "@/utils/money";

import { setNow } from "../helpers/time";

const feedAbi = parseAbi([
  "function getRoundData(uint80) view returns (uint80, int256, uint256, uint256, uint80)",
]);

it("reads the seeded round from the Anvil manifest", async () => {
  const [, , , observedAt] = await publicClientFor().readContract({
    address: anvilUsdNgnFeedAddress(), abi: feedAbi, functionName: "getRoundData", args: [1n],
  });
  // The shared chain may have been seeded minutes before this file starts.
  setNow(new Date(Number(observedAt) * 1_000).toISOString());
  const fx = await readAnvilUsdNgnFx(300);
  expect(fx.source.roundId).toBe(1n);
  expect(ngnToUsd(150_000n, fx.rate, "floor")).toBe(1_000_000n);
});
