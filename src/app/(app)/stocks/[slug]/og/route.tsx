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
import { readPublicChart, readStockListing } from "@/server/app/reads";
import { STOCK_CARD_SIZE } from "@/server/app/stock-share";
import { CHART_RANGE_PERIODS } from "@/utils/chart-range";
import { NotFoundException } from "@/utils/exceptions";
import { formatChangeBps, formatNaira } from "@/utils/format";

const stockSlugPathSchema = z.object({
  slug: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
}).strict();

type StockSlugPath = z.infer<typeof stockSlugPathSchema>;

const LOGO_SIZE = 64;
const CHART_WIDTH = 1056;
const CHART_HEIGHT = 190;
const GAIN = "#3ddc97";
const LOSS = "#ff6b5a";
const MUTED = "#b8cac0";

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
    const [logo, chart] = await Promise.all([
      logoDataUri(profile.logoPath, request.nextUrl.origin),
      readPublicChart(profile.ticker, range, listing ? listing.id : null),
    ]);
    const path = chart?.status === "ok" ? chartPath(chart.points, CHART_WIDTH, CHART_HEIGHT) : null;
    const change = path === null ? null : chart?.change_bps ?? null;
    const tone = change !== null && change < 0 ? LOSS : GAIN;

    return new ImageResponse(
      (
        <div style={{
          display: "flex",
          width: "100%",
          height: "100%",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "44px 72px 52px",
          backgroundColor: "#08100c",
          color: "#fff",
          borderTop: `8px solid ${GAIN}`,
        }}>
          <div style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            paddingBottom: 22,
            borderBottom: "1px solid #293930",
          }}>
            <div style={{ color: GAIN, fontSize: 34, fontWeight: 700 }}>V3ST</div>
            <div style={{ color: MUTED, fontSize: 22 }}>Beta · Test money only</div>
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
              backgroundColor: "#fff",
              color: "#08100c",
              fontSize: 30,
              fontWeight: 700,
            }}>
              {logo === null
                ? profile.ticker.slice(0, 4)
                : <img src={logo} alt="" width={LOGO_SIZE} height={LOGO_SIZE} style={{ objectFit: "contain" }} />}
            </div>
            <div style={{ display: "flex", flex: 1, flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", color: GAIN, fontSize: 24 }}>
                {`${profile.ticker} · ${profile.sector}`}
              </div>
              <div style={{ fontSize: 64, fontWeight: 700, lineHeight: 1.04, letterSpacing: -2 }}>
                {profile.name}
              </div>
            </div>
            {path !== null && (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                <div style={{ fontSize: 44, fontWeight: 700 }}>{formatNaira(path.last)}</div>
                <div style={{ display: "flex", color: change === null ? MUTED : tone, fontSize: 26 }}>
                  {change === null
                    ? CHART_RANGE_PERIODS[range]
                    : `${formatChangeBps(change)} over ${CHART_RANGE_PERIODS[range]}`}
                </div>
              </div>
            )}
          </div>
          {path === null ? (
            <div style={{ maxWidth: 960, color: MUTED, fontSize: 30, lineHeight: 1.35 }}>
              {profile.summary}
            </div>
          ) : (
            <svg width={CHART_WIDTH} height={CHART_HEIGHT} viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}>
              <path d={`${path.d} L${CHART_WIDTH},${CHART_HEIGHT} L0,${CHART_HEIGHT} Z`} fill={tone} fillOpacity={0.14} />
              <path d={path.d} fill="none" stroke={tone} strokeWidth={4} strokeLinejoin="round" />
            </svg>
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
