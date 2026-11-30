import { expect, it, vi } from "vitest";

import { assignStockSlugs, STOCK_PROFILES, stockProfileBySlug } from "@/backend/content/stock-profiles";
import { reportError } from "@/backend/observability";
import { appCatalogService } from "@/backend/services/app/catalog";
import { getLandingTicker, profileOnlyTicker } from "@/server/landing";

it("builds profile-only rows with no numbers", () => {
  const dto = profileOnlyTicker();
  expect(dto.rows).toHaveLength(8);
  expect(dto.rows.every((r) => r.price_kobo === null && r.line_kobo.length === 0)).toBe(true);
  expect(dto.rows[0]!.logo_path).toBe("/stocks/aapl.svg");
  // SpaceX has traded on the Nasdaq since June 2026, so no profile is an estimate.
  expect(dto.rows.some((r) => r.price_is_estimate)).toBe(false);
  expect(dto.as_of).toBeNull();
});

it("generates unique name-based slugs and resolves each stock", () => {
  const rows = profileOnlyTicker().rows;
  expect(rows.map(({ slug }) => slug)).toEqual([
    "apple", "nvidia", "tesla", "microsoft", "amazon", "alphabet-google", "meta", "spacex",
  ]);
  for (const [ticker, profile] of Object.entries(STOCK_PROFILES)) {
    expect(stockProfileBySlug(profile.slug)?.ticker).toBe(ticker);
  }
  const matches = assignStockSlugs({
    FIRST: { ...STOCK_PROFILES.AAPL!, name: "Ácme & Co." },
    SECOND: { ...STOCK_PROFILES.AAPL!, name: "Acme Co" },
  });
  expect(matches.FIRST?.slug).toBe("acme-co");
  expect(matches.SECOND?.slug).toBe("acme-co-second");
});

it("returns null and reports the error when the read fails", async () => {
  vi.spyOn(appCatalogService, "publicTicker").mockRejectedValue(new Error("db down"));
  await expect(getLandingTicker()).resolves.toBeNull();
  expect(vi.mocked(reportError)).toHaveBeenCalled();
});
