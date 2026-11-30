import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import type { AuthenticatedUser } from "@/backend/middleware/types";
import { cuidSchema } from "@/backend/validators/index.validator";
import { AppError } from "@/components/app/app-error";
import { PublicStockPage } from "@/components/app/stocks/public-stock-page";
import { StockPage } from "@/components/app/stocks/stock-page";
import { moneyLimits } from "@/server/app/limits";
import {
  readChart,
  readPublicStockMarket,
  readStock,
  readStockAlias,
  readStockListing,
  readStockPreviewPrices,
} from "@/server/app/reads";
import { getCurrentCustomer } from "@/server/app/session";
import { stockMetadata, stockUrl } from "@/server/app/stock-share";
import type { AppStockPriceDto } from "@/types/app";
import { stockHref } from "@/utils/app-paths";

type PageProps = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  return stockMetadata((await params).slug);
}

async function customerStockPage(user: AuthenticatedUser, id: string) {
  const stock = await readStock(user, id);
  if (stock === undefined) notFound();
  if (stock === null) return <AppError />;
  const chart = await readChart(user, id, "1D");
  const profile = stock.slug === null ? undefined : stockProfileBySlug(stock.slug);
  return (
    <StockPage
      stock={stock}
      chart={chart}
      limits={moneyLimits()}
      shareUrl={profile?.logoPath ? stockUrl(profile.slug) : null}
    />
  );
}

export default async function StockDetailPage({ params }: PageProps) {
  const { slug } = await params;
  const profile = stockProfileBySlug(slug);
  if (!profile) {
    if (!cuidSchema.safeParse(slug).success) notFound();
    const canonicalSlug = await readStockAlias(slug);
    if (canonicalSlug !== null) permanentRedirect(stockHref(canonicalSlug));
    const user = await getCurrentCustomer();
    if (user === null) notFound();
    return customerStockPage(user, slug);
  }

  const user = await getCurrentCustomer();
  if (user === null && profile.logoPath === null) notFound();
  const listing = await readStockListing(profile.ticker);
  if (user !== null && listing) return customerStockPage(user, listing.id);
  if (profile.logoPath === null) notFound();

  const market = listing ? await readPublicStockMarket(listing) : null;
  let price: AppStockPriceDto | null = market?.price ?? null;
  if (listing === undefined) {
    const reference = (await readStockPreviewPrices())?.[profile.ticker];
    if (reference) price = { ...reference, price_status: "delayed", change_24h_bps: null };
  }

  return (
    <PublicStockPage
      profile={profile}
      price={price}
      chart={market?.chart ?? null}
      shareUrl={stockUrl(profile.slug)}
      signedIn={user !== null}
    />
  );
}
