import { describe, expect, it } from "vitest";

import {
  MARKET_RANGES,
  marketHistoryUrl,
  microUsdOf,
  parseTimeSeries,
} from "@/backend/integrations/twelve-data";
import { CHART_RANGES, parseChartRange, withChartRange } from "@/utils/chart-range";

describe("Twelve Data market history", () => {
  it("requests every chart range in UTC, oldest first", () => {
    for (const range of CHART_RANGES) {
      const url = marketHistoryUrl("AAPL", range, "key");
      expect(url.origin + url.pathname).toBe("https://api.twelvedata.com/time_series");
      expect(url.searchParams.get("symbol")).toBe("AAPL");
      expect(url.searchParams.get("interval")).toBe(MARKET_RANGES[range].interval);
      expect(url.searchParams.get("timezone")).toBe("UTC");
      expect(url.searchParams.get("order")).toBe("asc");
    }
  });

  it("reads decimal closes as exact micro-dollars", () => {
    expect(microUsdOf("234.5")).toBe(234_500_000n);
    expect(microUsdOf("0.0000019")).toBe(1n);
    expect(microUsdOf("12")).toBe(12_000_000n);
  });

  it("parses intraday and daily bars into ascending, unique points", () => {
    const points = parseTimeSeries([
      { datetime: "2026-11-27 20:55:00", close: "236.10" },
      { datetime: "2026-11-27 20:50:00", close: "235.00" },
      { datetime: "2026-11-27 20:55:00", close: "236.20" },
      { datetime: "2026-11-26", close: "0" },
    ]);
    expect(points.map(({ t }) => t.toISOString())).toEqual([
      "2026-11-27T20:50:00.000Z",
      "2026-11-27T20:55:00.000Z",
    ]);
    expect(points.map(({ priceMicroUsd }) => priceMicroUsd)).toEqual([235_000_000n, 236_200_000n]);
    expect(parseTimeSeries([{ datetime: "2026-11-26", close: "1" }])[0]!.t.toISOString()).toBe(
      "2026-11-26T00:00:00.000Z",
    );
  });
});

describe("chart range URLs", () => {
  it("keeps the default range out of the URL", () => {
    expect(withChartRange("/stocks/apple", "1D")).toBe("/stocks/apple");
    expect(withChartRange("/stocks/apple", "1M")).toBe("/stocks/apple?range=1M");
  });

  it("accepts only known ranges", () => {
    expect(parseChartRange("1Y")).toBe("1Y");
    expect(parseChartRange("5Y")).toBeNull();
    expect(parseChartRange(["1Y", "1M"])).toBeNull();
    expect(parseChartRange(undefined)).toBeNull();
  });
});
