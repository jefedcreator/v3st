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
import { stockJsonLd, stockMetadata, stockUrl } from "@/server/app/stock-share";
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

// The price the public page shows: the listing's own when the chain has it,
// else the beta reference price, which has no 24-hour change.
async function publicPrice(profile: StockProfile & { ticker: string }): Promise<AppStockPriceDto | null> {
  const listing = await readStockListing(profile.ticker);
  if (listing === undefined) return null;
  if (listing !== null) return readPublicStockPrice(listing);
  const reference = (await readStockPreviewPrices())?.[profile.ticker];
  return reference ? { ...reference, price_status: "delayed", change_24h_bps: null } : null;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const range = await chartRangeOf(searchParams);
  const profile = stockProfileBySlug(slug);
  if (!profile) return stockMetadata(slug, range, null, null);
  const [chart, price] = await Promise.all([publicChart(profile, range), publicPrice(profile)]);
  return stockMetadata(slug, range, chart, price);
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

async function PublicStockContent({
  profile,
  range,
  signedIn,
}: {
  profile: StockProfile & { ticker: string };
  range: ChartRange;
  signedIn: boolean;
}) {
  const listing = await readStockListing(profile.ticker);
  const [price, chart] = await Promise.all([
    publicPrice(profile),
    readPublicChart(profile.ticker, range, listing?.id ?? null),
  ]);

  return (
    <PublicStockPage
      profile={profile}
      price={price}
      range={range}
      chart={chart}
      shareUrl={stockUrl(profile.slug, range)}
      jsonLd={stockJsonLd(profile, range, price, chart)}
      signedIn={signedIn}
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
  if (user !== null) {
    const listing = await readStockListing(profile.ticker);
    if (listing) return customerStockPage(user, listing.id, range);
  }
  if (profile.logoPath === null) notFound();

  return <PublicStockContent profile={profile} range={range} signedIn={user !== null} />;
}
