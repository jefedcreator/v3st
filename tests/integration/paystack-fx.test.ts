import { expect, it } from "vitest";

import { readAnvilUsdNgnFx } from "@/backend/services/ramp/paystack/fx";
import { ngnToUsd } from "@/utils/money";

it("reads the seeded round from the Anvil manifest", async () => {
  const fx = await readAnvilUsdNgnFx(300);
  expect(fx.source.roundId).toBe(1n);
  expect(ngnToUsd(150_000n, fx.rate, "floor")).toBe(1_000_000n);
});
