import type { Metadata } from "next";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import { env } from "@/env";
import type { AppChartDto, AppStockPriceDto, ChartRange } from "@/types/app";
import { stockHref } from "@/utils/app-paths";
import { CHART_RANGE_PERIODS, DEFAULT_CHART_RANGE, withChartRange } from "@/utils/chart-range";
import { formatChangeBps, formatLagosDateTime, formatNaira } from "@/utils/format";

// Every interacti product's card shares an 875×875 square, laid out on a
// 1200px canvas and scaled down as one piece. The landscape is the shape
// Facebook, LinkedIn, Slack and Discord document, and stays second.
export const STOCK_CARD_SQUARE = { width: 875, height: 875 } as const;
export const STOCK_CARD_CANVAS = 1200;
export const STOCK_CARD_LANDSCAPE = { width: 1200, height: 630 } as const;
// The legacy size name; the landscape is still what `/og` serves with no switch.
export const STOCK_CARD_SIZE = STOCK_CARD_LANDSCAPE;

// The beta line every share carries, whatever the page says.
export const STOCK_CARD_BETA = "Beta · Test money only";

// The shareable page for one chart range; the default range has no param.
export function stockUrl(slug: string, range: ChartRange = DEFAULT_CHART_RANGE): string {
  return new URL(withChartRange(stockHref(slug), range), env.NEXT_PUBLIC_APP_URL).href;
}

// The share card's public address, under the API like every other server
// route; the page it describes stays at /stocks/[slug].
export function stockCardUrl(slug: string, range: ChartRange, landscape = false): string {
  const url = new URL(withChartRange(`/api/v1/stocks/${encodeURIComponent(slug)}/og`, range), env.NEXT_PUBLIC_APP_URL);
  // Landscape is the no-switch form, so already-cached card URLs keep working.
  if (landscape) url.searchParams.set("format", "landscape");
  return url.href;
}

// "Apple (AAPL)".
export function stockName(name: string, ticker: string): string {
  return `${name} (${ticker})`;
}

// "Apple (AAPL) · V3ST" on the default range, otherwise names the range too.
export function stockTitle(name: string, ticker: string, range: ChartRange): string {
  return `${stockName(name, ticker)} · ${range === DEFAULT_CHART_RANGE ? "V3ST" : `${range} · V3ST`}`;
}

// "Apple +4.21% over the past month." when the chart has a change.
export function chartMove(name: string, chart: AppChartDto | null): string | null {
  if (chart?.status !== "ok" || chart.change_bps === null) return null;
  return `${name} ${formatChangeBps(chart.change_bps)} over ${CHART_RANGE_PERIODS[chart.range]}.`;
}

// A price line for the share body: "Beta reference price ₦1,234,567 as of
// Thu 20 Nov, 09:14." A price the API didn't return, or marks unavailable,
// says so and never becomes ₦0.
export function priceSummary(price: AppStockPriceDto | null): string {
  if (price?.price_kobo == null || price.price_status === "unavailable") {
    return "The price is unavailable right now.";
  }
  const label = price.price_status === "delayed" ? "Delayed price" : "Beta reference price";
  const asOf = price.price_as_of ? ` as of ${formatLagosDateTime(price.price_as_of)}` : "";
  return `${label} ${formatNaira(price.price_kobo)}${asOf}.`;
}

// The latest close over the chart range, or null while no single point can
// stand for "the price": every point in the range, the point after the range
// or no chart at all.
export function chartClose(price: AppStockPriceDto | null, chart: AppChartDto | null): string | null {
  if (chart?.status !== "ok") return null;
  if (price?.price_kobo != null && price.price_status !== "unavailable") return price.price_kobo;
  if (chart.points.length === 1) return chart.points[0]!.price_kobo;
  return null;
}

// The words the card draws (the route only composes them), so they are checked
// without a pixel renderer: the whole card is a fallback when there is no
// chart, and the stats beside a chart.
export type StockCardContent = {
  title: string;
  price: string | null;
  change: string | null;
  caption: string | null;
  body: string | null;
};

export function stockCardContent(
  profile: { name: string; ticker: string; sector: string; summary: string },
  range: ChartRange,
  price: AppStockPriceDto | null,
  chart: AppChartDto | null,
): StockCardContent {
  const title = stockName(profile.name, profile.ticker);
  if (chart?.status !== "ok") {
    return { title, price: null, change: null, caption: null, body: profile.summary };
  }
  const close = chartClose(price, chart);
  if (close === null) {
    return { title, price: null, change: null, caption: null, body: profile.summary };
  }
  const period = CHART_RANGE_PERIODS[range];
  return {
    title,
    price: formatNaira(close),
    change: chart.change_bps === null ? null : formatChangeBps(chart.change_bps),
    // The current reference price says how fresh it is; a close within the
    // range can only promise that it is the last one in the chart.
    caption: close === price?.price_kobo
      ? `${price.price_status === "delayed" ? "Delayed" : "Latest"} ${period}`
      : `Last over ${period}`,
    body: null,
  };
}

// A search engine's stock result: the company and the figures the page shows.
// A chart that failed contributes nothing rather than an unknown value.
export function stockJsonLd(
  profile: { name: string; ticker: string; sector: string; summary: string; slug: string },
  range: ChartRange,
  price: AppStockPriceDto | null,
  chart: AppChartDto | null,
) {
  const url = stockUrl(profile.slug, range);
  const close = chartClose(price, chart);
  return {
    "@context": "https://schema.org",
    "@type": "Corporation",
    name: profile.name,
    tickerSymbol: profile.ticker,
    description: profile.summary,
    url,
    ...(close === null ? {} : { additionalProperty: [
      { "@type": "PropertyValue", name: `Price (${profile.ticker}, naira)`, value: formatNaira(close) },
      ...(chart?.status === "ok" && chart.change_bps !== null
        ? [{ "@type": "PropertyValue", name: `Change over ${CHART_RANGE_PERIODS[range]}`, value: formatChangeBps(chart.change_bps) }]
        : []),
    ] }),
  };
}

export function stockMetadata(
  slug: string,
  range: ChartRange,
  chart: AppChartDto | null,
  price: AppStockPriceDto | null,
): Metadata {
  const profile = stockProfileBySlug(slug);
  if (!profile?.logoPath) return { title: "Stock · V3ST" };

  const name = stockName(profile.name, profile.ticker);
  const title = stockTitle(profile.name, profile.ticker, range);
  const move = chartMove(profile.name, chart);
  const description = move === null ? profile.summary : `${move} ${profile.summary} ${priceSummary(price)}`;
  const url = stockUrl(profile.slug, range);
  const alt = `${name} price over ${CHART_RANGE_PERIODS[range]} · ${profile.sector} · V3ST beta, test money only`;
  // The square leads: Open Graph takes a list, and almost every crawler reads
  // the first entry that clears its minimums. The landscape stays second for
  // the clients that pick by best fit.
  const square = { url: stockCardUrl(profile.slug, range), ...STOCK_CARD_SQUARE, alt };
  const landscape = { url: stockCardUrl(profile.slug, range, true), ...STOCK_CARD_LANDSCAPE, alt };

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: "website",
      siteName: "V3ST",
      locale: "en_NG",
      url,
      title,
      description,
      images: [square, landscape],
    },
    twitter: { card: "summary_large_image", title, description, images: [square] },
  };
}
