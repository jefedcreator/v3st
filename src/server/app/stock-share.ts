import type { Metadata } from "next";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import { env } from "@/env";
import type { AppChartDto, ChartRange } from "@/types/app";
import { stockHref } from "@/utils/app-paths";
import { CHART_RANGE_PERIODS, DEFAULT_CHART_RANGE, withChartRange } from "@/utils/chart-range";
import { formatChangeBps } from "@/utils/format";

export const STOCK_CARD_SIZE = { width: 1200, height: 630 };

// The shareable page for one chart range; the default range has no param.
export function stockUrl(slug: string, range: ChartRange = DEFAULT_CHART_RANGE): string {
  return new URL(withChartRange(stockHref(slug), range), env.NEXT_PUBLIC_APP_URL).href;
}

export function stockCardUrl(slug: string, range: ChartRange): string {
  return new URL(withChartRange(`${stockHref(slug)}/og`, range), env.NEXT_PUBLIC_APP_URL).href;
}

// "Apple +4.21% over the past month." when the chart has a change.
export function chartMove(name: string, chart: AppChartDto | null): string | null {
  if (chart?.status !== "ok" || chart.change_bps === null) return null;
  return `${name} ${formatChangeBps(chart.change_bps)} over ${CHART_RANGE_PERIODS[chart.range]}.`;
}

export function stockMetadata(slug: string, range: ChartRange, chart: AppChartDto | null): Metadata {
  const profile = stockProfileBySlug(slug);
  if (!profile?.logoPath) return { title: "Stock · V3ST" };

  const name = `${profile.name} (${profile.ticker})`;
  const title = range === DEFAULT_CHART_RANGE ? `${name} · V3ST` : `${name} · ${range} · V3ST`;
  const move = chartMove(profile.name, chart);
  const description = move === null ? profile.summary : `${move} ${profile.summary}`;
  const url = stockUrl(profile.slug, range);
  const image = {
    url: stockCardUrl(profile.slug, range),
    alt: `${name} price over ${CHART_RANGE_PERIODS[range]} · ${profile.sector} · V3ST beta`,
    ...STOCK_CARD_SIZE,
  };

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { type: "website", siteName: "V3ST", url, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}
