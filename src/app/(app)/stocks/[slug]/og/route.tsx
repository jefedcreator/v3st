import { ImageResponse } from "next/og";
import { z } from "zod";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import { pathParamValidatorMiddleware, withMiddleware } from "@/backend/middleware";
import { STOCK_CARD_SIZE } from "@/server/app/stock-share";
import { NotFoundException } from "@/utils/exceptions";

const stockSlugPathSchema = z.object({
  slug: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
}).strict();

type StockSlugPath = z.infer<typeof stockSlugPathSchema>;

const LOGO_SIZE = 112;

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

export const GET = withMiddleware<null, StockSlugPath, null>(
  async (request) => {
    const profile = stockProfileBySlug(request.params!.slug);
    if (!profile?.logoPath) throw new NotFoundException("Stock not found");
    const logo = await logoDataUri(profile.logoPath, request.nextUrl.origin);

    return new ImageResponse(
      (
        <div style={{
          display: "flex",
          width: "100%",
          height: "100%",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "56px 72px 64px",
          backgroundColor: "#08100c",
          color: "#fff",
          borderTop: "8px solid #3ddc97",
        }}>
          <div style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            paddingBottom: 28,
            borderBottom: "1px solid #293930",
          }}>
            <div style={{ color: "#3ddc97", fontSize: 38, fontWeight: 700 }}>V3ST</div>
            <div style={{ color: "#b8cac0", fontSize: 22 }}>Beta · Test money only</div>
          </div>
          <div style={{ display: "flex", alignItems: "flex-end", gap: 48 }}>
            <div style={{ display: "flex", flex: 1, flexDirection: "column", gap: 14 }}>
              <div style={{ display: "flex", color: "#3ddc97", fontSize: 26 }}>
                {`${profile.ticker} · ${profile.sector}`}
              </div>
              <div style={{ fontSize: 78, fontWeight: 700, lineHeight: 1.04, letterSpacing: -3 }}>
                {profile.name}
              </div>
              <div style={{ maxWidth: 880, color: "#b8cac0", fontSize: 30, lineHeight: 1.35 }}>
                {profile.summary}
              </div>
            </div>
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
              fontSize: 44,
              fontWeight: 700,
            }}>
              {logo === null
                ? profile.ticker.slice(0, 4)
                : <img src={logo} alt="" width={LOGO_SIZE} height={LOGO_SIZE} style={{ objectFit: "contain" }} />}
            </div>
          </div>
        </div>
      ),
      {
        ...STOCK_CARD_SIZE,
        headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400" },
      },
    );
  },
  [pathParamValidatorMiddleware(stockSlugPathSchema)],
  { audience: "customer" },
);
