import { ImageResponse } from "next/og";
import { z } from "zod";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import {
  pathParamValidatorMiddleware,
  queryValidatorMiddleware,
  withMiddleware,
} from "@/backend/middleware";
import { chartQuerySchema, type ChartQuerySchema } from "@/backend/validators/app/catalog.validator";
import { chartPath } from "@/components/app/stocks/chart-path";
import { readPublicChart, readPublicStockPrice, readStockListing } from "@/server/app/reads";
import {
  STOCK_CARD_BETA,
  STOCK_CARD_SIZE,
  stockCardContent,
} from "@/server/app/stock-share";
import { CHART_RANGE_PERIODS } from "@/utils/chart-range";
import { NotFoundException } from "@/utils/exceptions";

const stockSlugPathSchema = z.object({
  slug: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
}).strict();

type StockSlugPath = z.infer<typeof stockSlugPathSchema>;

const LOGO_SIZE = 64;
const CHART_WIDTH = 1056;
const CHART_HEIGHT = 200;

// src/styles/globals.css (@theme). Satori draws outside the page and resolves
// none of the CSS custom properties, so the card carries the values it uses.
const VOID = "#020604";
const SURFACE = "#08100C";
const STROKE = "#15211B";
const HEADING = "#FFFFFF";
const INK = "#E3EBE6";
const MUTED = "#93A69B";
const GAIN = "#3DDC97";
const LOSS = "#FF6B5A";
// Public files are served by the CDN, not bundled with the function, so the
// logo is fetched from this site. The card falls back to the ticker letters.
async function logoDataUri(logoPath: string, origin: string): Promise<string | null> {
  try {
    const response = await fetch(new URL(logoPath, origin), { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) return null;
    const type = response.headers.get("content-type")?.split(";")[0] ?? "image/svg+xml";
    const bytes = Buffer.from(await response.arrayBuffer());
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

export const GET = withMiddleware<null, StockSlugPath, ChartQuerySchema>(
  async (request) => {
    const profile = stockProfileBySlug(request.params!.slug);
    if (!profile?.logoPath) throw new NotFoundException("Stock not found");
    const { range } = request.query!;
    const listing = await readStockListing(profile.ticker);
    const [logo, chart, price] = await Promise.all([
      logoDataUri(profile.logoPath, request.nextUrl.origin),
      readPublicChart(profile.ticker, range, listing ? listing.id : null),
      listing ? readPublicStockPrice(listing) : null,
    ]);
    const content = stockCardContent(profile, range, price, chart);
    const path = chart?.status === "ok" ? chartPath(chart.points, CHART_WIDTH, CHART_HEIGHT) : null;
    const down = chart?.status === "ok" && chart.change_bps !== null && chart.change_bps < 0;
    const tone = down ? LOSS : GAIN;

    return new ImageResponse(
      (
        <div style={{
          display: "flex",
          width: "100%",
          height: "100%",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "40px 64px 44px",
          backgroundImage: `radial-gradient(ellipse 720px 380px at 12% 118%, ${SURFACE}, ${VOID} 72%)`,
          backgroundColor: VOID,
          color: INK,
          borderTop: `8px solid ${GAIN}`,
        }}>
          <div style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            paddingBottom: 18,
            borderBottom: `1px solid ${STROKE}`,
          }}>
            <div style={{ display: "flex", color: HEADING, fontSize: 30, fontWeight: 700, letterSpacing: -1 }}>
              V3ST
            </div>
            <div style={{ display: "flex", color: GAIN, fontSize: 20, letterSpacing: 3 }}>
              {STOCK_CARD_BETA.toUpperCase()}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
            <div style={{
              display: "flex",
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
              width: LOGO_SIZE * 1.6,
              height: LOGO_SIZE * 1.6,
              borderRadius: 9999,
              border: `1px solid ${STROKE}`,
              backgroundColor: HEADING,
              color: VOID,
              fontSize: 30,
              fontWeight: 700,
            }}>
              {logo === null
                ? profile.ticker.slice(0, 4)
                : <img src={logo} alt="" width={LOGO_SIZE} height={LOGO_SIZE} style={{ objectFit: "contain" }} />}
            </div>
            <div style={{ display: "flex", flex: 1, flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", color: GAIN, fontSize: 22, letterSpacing: 2 }}>
                {`${profile.ticker} · ${profile.sector.toUpperCase()}`}
              </div>
              <div style={{ fontSize: 58, fontWeight: 700, lineHeight: 1.04, letterSpacing: -2, color: HEADING }}>
                {content.title}
              </div>
            </div>
            {content.price !== null && (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                <div style={{ fontSize: 42, fontWeight: 700, color: HEADING }}>{content.price}</div>
                {content.change !== null && (
                  <div style={{ display: "flex", color: tone, fontSize: 24, fontWeight: 600 }}>
                    {content.change}
                  </div>
                )}
                {content.caption !== null && (
                  <div style={{ display: "flex", color: MUTED, fontSize: 20 }}>{content.caption}</div>
                )}
              </div>
            )}
          </div>
          {path === null ? (
            <div style={{ maxWidth: 980, color: MUTED, fontSize: 28, lineHeight: 1.35 }}>
              {content.body}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <svg width={CHART_WIDTH} height={CHART_HEIGHT} viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}>
                <path d={`${path.d} L${CHART_WIDTH},${CHART_HEIGHT} L0,${CHART_HEIGHT} Z`} fill={tone} fillOpacity={0.14} />
                <path d={path.d} fill="none" stroke={tone} strokeWidth={4} strokeLinejoin="round" />
              </svg>
              <div style={{ display: "flex", justifyContent: "space-between", color: MUTED, fontSize: 18 }}>
                <span>{CHART_RANGE_PERIODS[range]}</span>
                <span>Beta prices · test money only</span>
              </div>
            </div>
          )}
        </div>
      ),
      {
        ...STOCK_CARD_SIZE,
        headers: { "Cache-Control": "public, max-age=900, s-maxage=3600" },
      },
    );
  },
  [pathParamValidatorMiddleware(stockSlugPathSchema), queryValidatorMiddleware(chartQuerySchema)],
  { audience: "customer" },
);
