import { unstable_cache } from "next/cache";
import { z } from "zod";

import type { ChartRange } from "@/types/app";

// Twelve Data's time series API supplies real US share price history for every
// chart range. Prices are US dollars per share at each bar's close.
const TIME_SERIES_URL = "https://api.twelvedata.com/time_series";

type RangeRequest = { interval: string; outputsize: number; revalidateSeconds: number };

// Bar counts follow the regular US session (6.5 hours). Each response is cached
// for a fraction of its range to stay within the plan's daily request budget.
export const MARKET_RANGES: Record<ChartRange, RangeRequest> = {
  "1D": { interval: "5min", outputsize: 78, revalidateSeconds: 900 },
  "1W": { interval: "30min", outputsize: 65, revalidateSeconds: 1_800 },
  "1M": { interval: "1h", outputsize: 154, revalidateSeconds: 3_600 },
  "3M": { interval: "1day", outputsize: 63, revalidateSeconds: 43_200 },
  "1Y": { interval: "1day", outputsize: 252, revalidateSeconds: 43_200 },
  ALL: { interval: "1week", outputsize: 5_000, revalidateSeconds: 86_400 },
};

export type MarketPoint = { t: Date; priceMicroUsd: bigint };

// Cached values must be JSON, so bars cross the cache as strings.
type RawBar = { datetime: string; close: string };

const timeSeriesSchema = z.object({
  status: z.literal("ok"),
  values: z.array(z.object({
    datetime: z.string().regex(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/),
    close: z.string().regex(/^\d+(?:\.\d+)?$/),
  })),
});

export function marketHistoryUrl(ticker: string, range: ChartRange, apiKey: string): URL {
  const spec = MARKET_RANGES[range];
  const url = new URL(TIME_SERIES_URL);
  url.search = new URLSearchParams({
    symbol: ticker,
    interval: spec.interval,
    outputsize: String(spec.outputsize),
    timezone: "UTC",
    order: "asc",
    apikey: apiKey,
  }).toString();
  return url;
}

// Decimal dollars to micro-dollars without floating point.
export function microUsdOf(close: string): bigint {
  const [whole = "0", fraction = ""] = close.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}

// Dates with no time are daily or weekly bars; both are read as UTC.
function barTime(datetime: string): Date {
  return new Date(datetime.length === 10 ? `${datetime}T00:00:00Z` : `${datetime.replace(" ", "T")}Z`);
}

// Ascending points with one bar per timestamp and no zero prices.
export function parseTimeSeries(bars: RawBar[]): MarketPoint[] {
  const byTime = new Map<number, MarketPoint>();
  for (const bar of bars) {
    const point = { t: barTime(bar.datetime), priceMicroUsd: microUsdOf(bar.close) };
    if (Number.isNaN(point.t.getTime()) || point.priceMicroUsd <= 0n) continue;
    byTime.set(point.t.getTime(), point);
  }
  return [...byTime.values()].sort((a, b) => a.t.getTime() - b.t.getTime());
}

async function fetchBars(ticker: string, range: ChartRange, apiKey: string): Promise<RawBar[]> {
  const response = await fetch(marketHistoryUrl(ticker, range, apiKey), {
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Twelve Data responded ${response.status}`);
  // Errors, including rate limits, arrive as HTTP 200 with status "error".
  // Throwing keeps them out of the cache.
  const parsed = timeSeriesSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("Twelve Data returned no series");
  return parsed.data.values;
}

const cachedBars = Object.fromEntries(
  (Object.keys(MARKET_RANGES) as ChartRange[]).map((range) => [
    range,
    unstable_cache(
      (ticker: string, apiKey: string) => fetchBars(ticker, range, apiKey),
      ["twelve-data-time-series", range],
      { revalidate: MARKET_RANGES[range].revalidateSeconds },
    ),
  ]),
) as Record<ChartRange, (ticker: string, apiKey: string) => Promise<RawBar[]>>;

// Null when no key is configured or the provider fails; callers fall back to
// V3ST's own price snapshots.
export async function marketHistory(ticker: string, range: ChartRange): Promise<MarketPoint[] | null> {
  const apiKey = process.env.TWELVE_DATA_API_KEY;
  if (!apiKey) return null;
  try {
    return parseTimeSeries(await cachedBars[range](ticker, apiKey));
  } catch (error) {
    console.warn(`Market history unavailable for ${ticker} ${range}: ${(error as Error).message}`);
    return null;
  }
}
