"use client";

import * as React from "react";

import type { AppStockListItemDto } from "@/types/app";
import { useNow } from "@/hooks/app/use-now";
import { useStocksQuery } from "@/hooks/app/use-stocks";
import { Input, Label } from "@/primitives";
import { matchesStockSearch } from "@/utils/stock-search";
import { ListTabs, StockPreviewRow, StockRow, type StockPreview } from "./stock-row";

// The URL keeps the search and the switch, written with replaceState so the
// page never re-renders on the server for a keystroke (as fluid does).
function writeUrl(q: string, watchlist: boolean) {
  const params = new URLSearchParams();
  if (q !== "") params.set("q", q);
  if (watchlist) params.set("watchlist", "true");
  const suffix = params.toString() === "" ? "" : `?${params.toString()}`;
  window.history.replaceState(window.history.state, "", `/stocks${suffix}`);
}

// Find a stock: search plus the All / Watchlist switch.
export function StocksPage({
  q,
  watchlist: initialWatchlist,
  initial,
  preview,
}: {
  q: string;
  watchlist: boolean;
  initial: AppStockListItemDto[];
  preview: StockPreview[];
}) {
  const now = useNow(60_000);
  const [text, setText] = React.useState(q);
  const [watchlist, setWatchlist] = React.useState(initialWatchlist);
  const query = text.trim();

  React.useEffect(() => {
    writeUrl(query, watchlist);
  }, [query, watchlist]);

  const { data, error } = useStocksQuery(initial);
  const unavailable = data.length === 0 && error === null;
  const stocks = data.filter(
    (stock) => (!watchlist || stock.on_watchlist) && matchesStockSearch(stock, query),
  );
  const previews = unavailable && !watchlist
    ? preview.filter((stock) => matchesStockSearch(stock, query))
    : [];
  const empty = stocks.length === 0 && previews.length === 0;

  return (
    <div className="flex flex-col gap-4 pt-4">
      <h1 className="type-app-title text-heading">Stocks</h1>
      <div className="flex flex-col gap-2">
        <Label htmlFor="stock-search">Search stocks</Label>
        <Input
          id="stock-search"
          type="search"
          placeholder="Apple, NVIDIA…"
          autoComplete="off"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ListTabs watchlist={watchlist} onChange={setWatchlist} />
        <p className="text-subtle text-[13px]">
          {unavailable ? "Stock trading is unavailable right now." : "Beta prices in naira"}
        </p>
      </div>
      <div className="flex flex-col">
        {error !== null && empty && (
          <p role="status" className="text-loss py-6 text-sm">
            {error.message}
          </p>
        )}
        {stocks.map((stock) => (
          <StockRow key={stock.id} stock={stock} now={now} />
        ))}
        {previews.map((stock) => (
          <StockPreviewRow key={stock.ticker} stock={stock} />
        ))}
        {error === null && empty && query !== "" && (
          <p className="text-muted-foreground py-6 text-sm">No stocks match &quot;{query}&quot;.</p>
        )}
        {error === null && empty && query === "" && watchlist && (
          <p className="text-muted-foreground py-6 text-sm">
            Your watchlist is empty.{!unavailable && " Tap the star on a stock to add it."}
          </p>
        )}
      </div>
    </div>
  );
}
