import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { GET } from "@/app/api/v1/stocks/[id]/og/route";
import type { AppChartDto, AppStockPriceDto } from "@/types/app";

const PRICE = {
  price_kobo: "123456750",
  price_status: "live",
  price_as_of: "2026-11-20T12:00:00Z",
  change_24h_bps: -120,
} satisfies AppStockPriceDto;

const CHART: AppChartDto = {
  range: "1D",
  status: "ok",
  points: [
    { t: "2026-11-20T11:00:00Z", price_kobo: "124956225" },
    { t: "2026-11-20T12:00:00Z", price_kobo: PRICE.price_kobo },
  ],
  change_bps: -120,
  source: "reference",
};

vi.mock("@/server/app/reads", () => ({
  readStockListing: async () => ({ id: "amazon-listing" }),
  readPublicChart: async () => CHART,
  readPublicStockPrice: async () => PRICE,
}));

it.each([
  { search: "", width: 875, height: 875 },
  { search: "?format=landscape", width: 1200, height: 630 },
])("renders a ₦ price at $width×$height without a remote font", async ({ search, width, height }) => {
  const origin = "http://localhost:3000";
  const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network unavailable"));
  try {
    const response = await GET(new NextRequest(`${origin}/api/v1/stocks/amazon/og${search}`), {
      params: Promise.resolve({ id: "amazon" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await response.arrayBuffer());
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
    // Satori tries to fetch a fallback font when the selected face lacks a glyph.
    expect(fetchMock.mock.calls.map(([input]) => new Request(input).url)).toEqual([`${origin}/stocks/amzn.svg`]);
  } finally {
    fetchMock.mockRestore();
  }
});
