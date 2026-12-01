import { expect, it } from "vitest";

import { STOCK_PROFILES } from "@/backend/content/stock-profiles";
import {
  chartClose,
  chartMove,
  priceSummary,
  stockCardContent,
  stockCardUrl,
  stockJsonLd,
  stockMetadata,
  stockName,
  stockUrl,
} from "@/server/app/stock-share";
import type { AppChartDto, AppStockPriceDto } from "@/types/app";

const PROFILE = { ...STOCK_PROFILES.AAPL!, ticker: "AAPL" };

const PRICE: AppStockPriceDto = {
  price_kobo: "123456700",
  price_status: "live",
  price_as_of: "2026-11-20T08:14:00Z",
  change_24h_bps: 124,
};

const CHART: AppChartDto = {
  range: "1M",
  status: "ok",
  points: [
    { t: "2026-10-20T00:00:00Z", price_kobo: "110000000" },
    { t: "2026-11-20T00:00:00Z", price_kobo: "123456700" },
  ],
  change_bps: 421,
  source: "market",
};

it("names the company in a share and a page description", () => {
  expect(stockName("Apple", "AAPL")).toBe("Apple (AAPL)");
  expect(chartMove("Apple", CHART)).toBe("Apple +4.21% over the past month.");
  // A chart with no change, or none at all, claims no movement.
  expect(chartMove("Apple", { ...CHART, change_bps: null })).toBeNull();
  expect(chartMove("Apple", null)).toBeNull();
  expect(chartMove("Apple", { ...CHART, status: "not_enough_data" })).toBeNull();
});

it("reads a price line, and says so when the API has none", () => {
  // 08:14 UTC is 09:14 in Lagos, on a Friday.
  expect(priceSummary(PRICE)).toBe(
    "Beta reference price ₦1,234,567 as of Fri 20 Nov, 09:14.",
  );
  expect(priceSummary({ ...PRICE, price_status: "delayed" })).toContain("Delayed price ₦1,234,567");
  // An unknown price is never ₦0, however the API marks it.
  expect(priceSummary(null)).toBe("The price is unavailable right now.");
  expect(priceSummary({ ...PRICE, price_kobo: null })).toBe("The price is unavailable right now.");
  expect(priceSummary({ ...PRICE, price_status: "unavailable" })).toBe("The price is unavailable right now.");
});

it("takes the card's close from the price, the range's only point, or nothing", () => {
  expect(chartClose(PRICE, CHART)).toBe("123456700");
  expect(chartClose(null, { ...CHART, points: [CHART.points[0]!] })).toBe("110000000");
  // Two points with no live price cannot stand for "the price".
  expect(chartClose(null, CHART)).toBeNull();
  expect(chartClose(PRICE, null)).toBeNull();
});

it("draws a chart card's figures, labelled by their freshness", () => {
  expect(stockCardContent(PROFILE, "1M", PRICE, CHART)).toEqual({
    title: "Apple (AAPL)",
    price: "₦1,234,567",
    change: "+4.21%",
    caption: "Latest the past month",
    body: null,
  });
  // A delayed price says so, and a range close is only the last point in it.
  expect(stockCardContent(PROFILE, "1M", { ...PRICE, price_status: "delayed" }, CHART).caption)
    .toBe("Delayed the past month");
  expect(stockCardContent(PROFILE, "1M", null, { ...CHART, points: [CHART.points[0]!] }).caption)
    .toBe("Last over the past month");
});

it("falls back to the company's summary when there is no chart", () => {
  const card = stockCardContent(PROFILE, "1D", PRICE, null);
  expect(card).toEqual({
    title: "Apple (AAPL)",
    price: null,
    change: null,
    caption: null,
    body: PROFILE.summary,
  });
  expect(stockCardContent(PROFILE, "1D", PRICE, { ...CHART, status: "not_enough_data" }).price).toBeNull();
  // A failed chart with a live price has nothing to plot, so the card says nothing about money.
  expect(stockCardContent(PROFILE, "1D", PRICE, { ...CHART, status: "not_enough_data" }).body)
    .toBe(PROFILE.summary);
  // A price the API marks unavailable is not drawn as a figure either.
  expect(stockCardContent(PROFILE, "1M", { ...PRICE, price_status: "unavailable" }, CHART).price).toBeNull();
  // ...but the one point after the range still stands for the close.
  expect(chartClose({ ...PRICE, price_status: "unavailable" }, { ...CHART, points: CHART.points.slice(0, 1) }))
    .toBe("110000000");
});

it("describes the page for browsers and social previews, following the range", () => {
  const meta = stockMetadata("apple", "1M", CHART, PRICE);
  const url = stockUrl("apple", "1M");
  expect(meta.title).toBe("Apple (AAPL) · 1M · V3ST");
  expect(meta.description).toBe(
    `Apple +4.21% over the past month. ${PROFILE.summary} Beta reference price ₦1,234,567 as of Fri 20 Nov, 09:14.`,
  );
  expect(meta.alternates).toEqual({ canonical: url });
  expect(meta.openGraph).toMatchObject({
    type: "website",
    siteName: "V3ST",
    locale: "en_NG",
    url,
    title: "Apple (AAPL) · 1M · V3ST",
  });
  const images = (meta.openGraph as { images: { url: string; width: number; height: number }[] }).images;
  // The square leads for the crawlers; the landscape follows.
  expect(images[0]).toMatchObject({ url: stockCardUrl("apple", "1M"), width: 875, height: 875 });
  expect(images[1]).toMatchObject({ url: stockCardUrl("apple", "1M", true), width: 1200, height: 630 });
  expect(stockCardUrl("apple", "1M", true)).toContain("format=landscape");
  // Twitter gets the square alone, like every interacti product's card.
  const twitterImages = (meta.twitter as { images: { url: string; width: number }[] }).images;
  expect(twitterImages).toHaveLength(1);
  expect(twitterImages[0]).toMatchObject({ width: 875, height: 875 });
  expect(meta.twitter).toMatchObject({ card: "summary_large_image" });
  // The default range keeps the plain URL.
  expect(stockMetadata("apple", "1D", CHART, PRICE).title).toBe("Apple (AAPL) · V3ST");
  expect(stockUrl("apple")).toBe(stockUrl("apple", "1D"));
  expect(stockUrl("apple")).not.toContain("range=");
});

it("publishes a stock result and never a made-up price", () => {
  const ld = stockJsonLd({ ...PROFILE }, "1M", PRICE, CHART);
  expect(ld).toMatchObject({
    "@context": "https://schema.org",
    "@type": "Corporation",
    name: "Apple",
    tickerSymbol: "AAPL",
    description: PROFILE.summary,
    url: stockUrl("apple", "1M"),
  });
  expect(ld.additionalProperty?.[0]).toMatchObject({ name: "Price (AAPL, naira)", value: "₦1,234,567" });

  const bare = stockJsonLd({ ...PROFILE }, "1M", null, null);
  expect(bare).not.toHaveProperty("additionalProperty");
  expect(JSON.stringify(bare)).not.toContain("₦");
});
