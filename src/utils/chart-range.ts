import type { ChartRange } from "@/types/app";

export const CHART_RANGES: readonly ChartRange[] = ["1D", "1W", "1M", "3M", "1Y", "ALL"];

// The range a stock page opens on; it is left out of URLs.
export const DEFAULT_CHART_RANGE: ChartRange = "1D";

// "over the past …" phrasing for captions and page descriptions.
export const CHART_RANGE_PERIODS: Record<ChartRange, string> = {
  "1D": "the past day",
  "1W": "the past week",
  "1M": "the past month",
  "3M": "the past 3 months",
  "1Y": "the past year",
  ALL: "all time",
};

// A `?range=` search param, or null when it is missing or not a range.
export function parseChartRange(value: string | string[] | undefined): ChartRange | null {
  return typeof value === "string" && (CHART_RANGES as readonly string[]).includes(value)
    ? (value as ChartRange)
    : null;
}

// A path with its range search param; the default range keeps the bare path.
export function withChartRange(path: string, range: ChartRange): string {
  return range === DEFAULT_CHART_RANGE ? path : `${path}?range=${range}`;
}
