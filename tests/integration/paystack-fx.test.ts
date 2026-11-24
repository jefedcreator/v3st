import { expect, it } from "vitest";

import { cashRampVaultAbi, feedMirrorAbi } from "@/backend/services/onchain/abis";
import { rampContracts } from "@/backend/services/onchain/manifests";
import { publicClientFor } from "@/backend/services/onchain/testnet";
import { readRampFx } from "@/backend/services/ramp/paystack/fx";
import { ngnToUsd } from "@/utils/money";

import { setNow } from "../helpers/time";

it("quotes the seeded NGN / USD round and matches the vault's price", async () => {
  const { mirror, vault } = rampContracts(31337);
  const client = publicClientFor();
  const roundId = await client.readContract({ address: mirror, abi: feedMirrorAbi, functionName: "latestRoundId" });
  const [, , , observedAt] = await client.readContract({
    address: mirror, abi: feedMirrorAbi, functionName: "getRoundData", args: [roundId],
  });
  // The shared chain may have been seeded minutes before this file starts.
  setNow(new Date(Number(observedAt) * 1_000).toISOString());

  const fx = await readRampFx(31337);
  expect(fx.source.roundId).toBe(roundId);
  expect(ngnToUsd(160_000n, fx.rate, "floor")).toBe(1_000_000n);

  const [issued] = await client.readContract({
    address: vault, abi: cashRampVaultAbi, functionName: "quoteIssue", args: [160_001n, roundId],
  });
  const [owed] = await client.readContract({
    address: vault, abi: cashRampVaultAbi, functionName: "quoteRedemption", args: [160_001n, roundId],
  });
  expect(issued).toBe(ngnToUsd(160_001n, fx.rate, "floor"));
  expect(owed).toBe(ngnToUsd(160_001n, fx.rate, "ceil"));
});
