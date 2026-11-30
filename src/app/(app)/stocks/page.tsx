import type { Metadata } from "next";

import { AppError } from "@/components/app/app-error";
import { StocksPage } from "@/components/app/stocks/stocks-page";
import { readStocks } from "@/server/app/reads";
import { requireCustomer } from "@/server/app/session";
import { profileOnlyTicker } from "@/server/landing";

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
  const preview = profileOnlyTicker().rows
    .map(({ ticker, name, logo_path }) => ({ ticker, name, logo_path }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return <StocksPage q={q} watchlist={watchlist} initial={stocks} preview={preview} />;
}
