import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";

import { stockProfileBySlug, type StockProfile } from "@/backend/content/stock-profiles";
import type { AuthenticatedUser } from "@/backend/middleware/types";
import { cuidSchema } from "@/backend/validators/index.validator";
import { AppError } from "@/components/app/app-error";
import { PublicStockPage } from "@/components/app/stocks/public-stock-page";
import { StockPage } from "@/components/app/stocks/stock-page";
import { moneyLimits } from "@/server/app/limits";
import {
  readChart,
  readPublicChart,
  readPublicStockPrice,
  readStock,
  readStockAlias,
  readStockListing,
  readStockPreviewPrices,
} from "@/server/app/reads";
import { getCurrentCustomer } from "@/server/app/session";
import { stockMetadata, stockUrl } from "@/server/app/stock-share";
import type { AppStockPriceDto, ChartRange } from "@/types/app";
import { stockHref } from "@/utils/app-paths";
import { DEFAULT_CHART_RANGE, parseChartRange, withChartRange } from "@/utils/chart-range";

type PageProps = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string | string[] }>;
};

async function chartRangeOf(searchParams: PageProps["searchParams"]): Promise<ChartRange> {
  return parseChartRange((await searchParams).range) ?? DEFAULT_CHART_RANGE;
}

async function publicChart(profile: StockProfile & { ticker: string }, range: ChartRange) {
  const listing = await readStockListing(profile.ticker);
  return readPublicChart(profile.ticker, range, listing ? listing.id : null);
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const range = await chartRangeOf(searchParams);
  const profile = stockProfileBySlug(slug);
  const chart = profile?.logoPath ? await publicChart(profile, range) : null;
  return stockMetadata(slug, range, chart);
}

async function customerStockPage(user: AuthenticatedUser, id: string, range: ChartRange) {
  const stock = await readStock(user, id);
  if (stock === undefined) notFound();
  if (stock === null) return <AppError />;
  const chart = await readChart(user, id, range);
  const profile = stock.slug === null ? undefined : stockProfileBySlug(stock.slug);
  return (
    <StockPage
      stock={stock}
      range={range}
      chart={chart}
      limits={moneyLimits()}
      shareUrl={profile?.logoPath ? stockUrl(profile.slug, range) : null}
    />
  );
}

export default async function StockDetailPage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const range = await chartRangeOf(searchParams);
  const profile = stockProfileBySlug(slug);
  if (!profile) {
    if (!cuidSchema.safeParse(slug).success) notFound();
    const canonicalSlug = await readStockAlias(slug);
    if (canonicalSlug !== null) permanentRedirect(withChartRange(stockHref(canonicalSlug), range));
    const user = await getCurrentCustomer();
    if (user === null) notFound();
    return customerStockPage(user, slug, range);
  }

  const user = await getCurrentCustomer();
  if (user === null && profile.logoPath === null) notFound();
  const listing = await readStockListing(profile.ticker);
  if (user !== null && listing) return customerStockPage(user, listing.id, range);
  if (profile.logoPath === null) notFound();

  const [listedPrice, chart] = await Promise.all([
    listing ? readPublicStockPrice(listing) : null,
    publicChart(profile, range),
  ]);
  let price: AppStockPriceDto | null = listedPrice;
  if (listing === undefined) {
    const reference = (await readStockPreviewPrices())?.[profile.ticker];
    if (reference) price = { ...reference, price_status: "delayed", change_24h_bps: null };
  }

  return (
    <PublicStockPage
      profile={profile}
      price={price}
      range={range}
      chart={chart}
      shareUrl={stockUrl(profile.slug, range)}
      signedIn={user !== null}
    />
  );
}
