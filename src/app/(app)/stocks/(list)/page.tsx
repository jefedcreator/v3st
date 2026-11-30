import type { Metadata } from "next";

import { AppError } from "@/components/app/app-error";
import { StocksPage } from "@/components/app/stocks/stocks-page";
import { readStockPreviewPrices, readStocks } from "@/server/app/reads";
import { requireCustomer } from "@/server/app/session";
import { profileOnlyTicker } from "@/server/landing";
import { formatLagosDateTime } from "@/utils/format";

export const metadata: Metadata = {
  title: "Stocks · V3ST",
};

export default async function StocksListPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; watchlist?: string | string[] }>;
}) {
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q : "";
  const watchlist = params.watchlist === "true";
  const user = await requireCustomer("/stocks");
  const stocks = await readStocks(user);
  if (stocks === null) return <AppError />;
  const prices = stocks.length === 0 ? await readStockPreviewPrices() : null;
  const preview = profileOnlyTicker().rows
    .map(({ ticker, slug, name, logo_path }) => {
      const price = prices?.[ticker];
      return {
        ticker,
        slug,
        name,
        logo_path,
        price_kobo: price?.price_kobo ?? null,
        price_caption: price ? `Reference · ${formatLagosDateTime(price.price_as_of)}` : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return <StocksPage q={q} watchlist={watchlist} initial={stocks} preview={preview} />;
}
