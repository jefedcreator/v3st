import type { Prisma, Stock } from "@/server/prisma";
import { db } from "@/server/db";
import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { PUBLIC_TICKERS, STOCK_PROFILES, type StockProfile } from "@/backend/content/stock-profiles";
import { marketHistory } from "@/backend/integrations/twelve-data";
import type { PublicTickerDto, PublicTickerRow } from "@/types/landing";
import { WAD } from "@/backend/services/stocks/corporate-actions";
import { coinbaseNav } from "@/backend/services/stocks/coinbase-nav";
import { stockHistory, type ChartRange } from "@/backend/services/stocks/history";
import {
  referenceDisplay,
  referenceUsable,
  sharePriceMicroUsd,
} from "@/backend/services/stocks/reference";
import { ratesService } from "@/backend/services/rates";
import { positionService } from "@/backend/services/positions";
import { customerChain } from "@/backend/services/app/network";
import { displayValue } from "@/backend/services/app/valuation";
import { NotFoundException } from "@/utils/exceptions";
import type { Rate } from "@/utils/money";
import { matchesStockSearch } from "@/utils/stock-search";

import { sharesMicroOf, toKobo } from "./format";
import type { AppTrading, AppPriceStatus, AppStockRefDto, AppStockListItemDto, AppPositionSummaryDto, AppStockDetailDto, AppChartDto, AppStockPriceDto } from "@/types/app";

export type { AppTrading, AppPriceStatus, AppStockRefDto, AppStockListItemDto, AppPositionSummaryDto, AppStockDetailDto, AppChartDto } from "@/types/app";

function profileFor(ticker: string | null): StockProfile | undefined {
  return ticker !== null && Object.hasOwn(STOCK_PROFILES, ticker) ? STOCK_PROFILES[ticker] : undefined;
}

function profileOf(stock: Stock) {
  return profileFor(stock.displayTicker);
}

// The exchange symbol with real market history: public companies only, never
// test fixtures or companies whose price is an estimate.
function marketSymbol(ticker: string | null): string | null {
  const profile = profileFor(ticker);
  return profile?.logoPath && !profile.estimatedPrice ? ticker : null;
}

const listingOrder: Prisma.StockOrderByWithRelationInput[] = [
  { createdAt: "desc" },
  { id: "desc" },
];

// The change is measured on the naira points the customer sees.
function changeOf(points: { price_kobo: string }[]): number | null {
  const firstKobo = BigInt(points[0]!.price_kobo);
  const lastKobo = BigInt(points[points.length - 1]!.price_kobo);
  return firstKobo === 0n ? null : Number(((lastKobo - firstKobo) * 10_000n) / firstKobo);
}

// Share price (micro-USD per share) recorded in a snapshot row.
export function sharePriceFromSnapshot(
  priceMicroUsd: bigint,
  basis: string,
  multiplierWad: bigint,
): bigint {
  const tokenPrice =
    basis === "token_nav" ? priceMicroUsd : (priceMicroUsd * multiplierWad) / WAD;
  return (tokenPrice * WAD) / multiplierWad;
}

class AppCatalogService {
  inCatalog(stock: Stock): boolean {
    return (
      stock.chain === customerChain() &&
      stock.enabled &&
      !stock.delisted &&
      profileOf(stock) !== undefined
    );
  }

  stockRef(stock: Stock): AppStockRefDto {
    const profile = profileOf(stock);
    return {
      id: stock.id,
      slug: this.inCatalog(stock) ? profile?.slug ?? null : null,
      ticker: stock.displayTicker ?? stock.symbol,
      name: profile?.name ?? stock.name,
      logo_path: profile?.logoPath ?? null,
    };
  }

  async findListing(ticker: string): Promise<Stock | null> {
    return db.stock.findFirst({
      where: { chain: customerChain(), enabled: true, delisted: false, displayTicker: ticker },
      orderBy: listingOrder,
    });
  }

  async canonicalSlug(stockId: string): Promise<string | null> {
    const stock = await db.stock.findUnique({ where: { id: stockId } });
    if (!stock?.displayTicker || !this.inCatalog(stock)) return null;
    const profile = profileOf(stock);
    if (!profile?.logoPath) return null;
    const listing = await this.findListing(stock.displayTicker);
    return listing?.id === stock.id ? profile.slug : null;
  }

  async publicPrice(stock: Stock): Promise<AppStockPriceDto | null> {
    if (!this.inCatalog(stock) || !profileOf(stock)?.logoPath) return null;
    return this.priceFields(stock, await this.displayRate(), now());
  }

  // The chart on a public stock page and its share card. It needs no listing:
  // market history is read by ticker, and a listing adds V3ST's snapshots as
  // the fallback.
  async publicChart(ticker: string, range: ChartRange, stockId: string | null): Promise<AppChartDto> {
    if (!profileFor(ticker)?.logoPath) throw new NotFoundException("Stock not found");
    return this.chartFor(stockId, marketSymbol(ticker), range, await this.displayRate(), now());
  }

  private async displayRate(): Promise<Rate | null> {
    try {
      return (await ratesService.display()).payoutRate;
    } catch {
      return null;
    }
  }

  private tradingStatus(stock: Stock, at: Date): AppTrading {
    if (stock.paused || stock.delisted) return "paused";
    if (referenceUsable(stock, at)) return "available";
    return "prices_updating";
  }

  private async change24hBps(
    stock: Stock,
    sharePrice: bigint | null,
    rate: Rate | null,
    at: Date,
  ): Promise<number | null> {
    if (sharePrice === null || rate === null || sharePrice <= 0n) return null;
    const before = await stockHistory.priceBefore(stock.id, new Date(at.getTime() - 86_400_000));
    if (!before) return null;
    const beforeShare = sharePriceFromSnapshot(
      before.priceMicroUsd,
      before.basis,
      before.multiplierWad,
    );
    const beforeKobo = toKobo(beforeShare, before.rate ?? rate);
    const currentKobo = toKobo(sharePrice, rate);
    if (beforeKobo === 0n) return null;
    return Number(((currentKobo - beforeKobo) * 10_000n) / beforeKobo);
  }

  private async priceFields(
    stock: Stock,
    rate: Rate | null,
    at: Date,
  ): Promise<AppStockPriceDto> {
    const display = referenceDisplay(stock, at);
    // A price older than the display window is unknown to the customer: no
    // number is shown, only "unavailable".
    const sharePrice = display ? sharePriceMicroUsd(stock) : null;
    const priceStatus: AppPriceStatus = display ? display.status : "unavailable";
    return {
      price_kobo:
        sharePrice !== null && rate !== null ? toKobo(sharePrice, rate).toString() : null,
      price_status: priceStatus,
      price_as_of: display?.asOf.toISOString() ?? null,
      change_24h_bps: await this.change24hBps(stock, sharePrice, rate, at),
    };
  }

  private async listItem(
    stock: Stock,
    onWatchlist: boolean,
    rate: Rate | null,
    at: Date,
  ): Promise<AppStockListItemDto> {
    const profile = profileOf(stock);
    const display = referenceDisplay(stock, at);
    const sharePrice = display ? sharePriceMicroUsd(stock) : null;
    return {
      ...this.stockRef(stock),
      sector: profile?.sector ?? "Other",
      ...(await this.priceFields(stock, rate, at)),
      price_usd_micro: sharePrice === null ? null : sharePrice.toString(),
      trading: this.tradingStatus(stock, at),
      on_watchlist: onWatchlist,
      is_test: true,
    };
  }

  async list(
    userId: string,
    q: { query?: string; watchlist?: boolean },
  ): Promise<AppStockListItemDto[]> {
    const rows = await db.stock.findMany({
      where: {
        chain: customerChain(),
        enabled: true,
        delisted: false,
        displayTicker: { in: Object.keys(STOCK_PROFILES) },
      },
      orderBy: listingOrder,
    });
    if (rows.length === 0) return [];

    const watched = new Set(
      (await db.watchlistEntry.findMany({ where: { userId }, select: { stockId: true } }))
        .map((entry) => entry.stockId),
    );
    let stocks = rows.filter((stock) => this.inCatalog(stock));
    const listingIds = new Map<string, string>();
    for (const stock of stocks) {
      if (stock.displayTicker !== null && !listingIds.has(stock.displayTicker)) {
        listingIds.set(stock.displayTicker, stock.id);
      }
    }
    if (q.watchlist) stocks = stocks.filter((stock) => watched.has(stock.id));
    const query = q.query;
    if (query) stocks = stocks.filter((stock) => matchesStockSearch(this.stockRef(stock), query));
    if (stocks.length === 0) return [];

    const at = now();
    const rate = await this.displayRate();
    stocks.sort((a, b) => {
      const nameA = profileOf(a)?.name ?? a.name;
      const nameB = profileOf(b)?.name ?? b.name;
      return nameA.localeCompare(nameB);
    });
    return Promise.all(
      stocks.map(async (stock) => {
        const item = await this.listItem(stock, watched.has(stock.id), rate, at);
        // Multiple deployments can contain the same company. The other rows
        // still open their own authenticated detail by ID.
        if (listingIds.get(item.ticker) !== item.id) item.slug = null;
        return item;
      }),
    );
  }

  async previewPrices(): Promise<Record<string, { price_kobo: string; price_as_of: string }>> {
    const [references, { payoutRate }] = await Promise.all([
      coinbaseNav.read(PUBLIC_TICKERS),
      ratesService.display(),
    ]);
    const at = now().getTime();
    const maxAge = policy.onchain.reference.displayMaxAgeSeconds * 1_000;
    const prices: Record<string, { price_kobo: string; price_as_of: string }> = {};
    for (const reference of references) {
      const age = at - reference.referenceAsOf.getTime();
      if (age < 0 || age > maxAge) continue;
      const sharePrice = sharePriceFromSnapshot(
        reference.referencePriceMicroUsd,
        reference.referenceBasis,
        reference.multiplierWad,
      );
      const price = toKobo(sharePrice, payoutRate);
      if (price > 0n) {
        prices[reference.ticker] = {
          price_kobo: price.toString(),
          price_as_of: reference.referenceAsOf.toISOString(),
        };
      }
    }
    return prices;
  }

  // The landing page's read-only beta ticker: one row per profiled ticker that
  // carries a logo, in profile order, never test fixtures. A stock missing from
  // the catalog keeps its row with null prices rather than being dropped.
  async publicTicker(at: Date = now()): Promise<PublicTickerDto> {
    const rate = await this.displayRate();
    const rows = await db.stock.findMany({
      where: {
        chain: customerChain(),
        enabled: true,
        delisted: false,
        displayTicker: { in: [...PUBLIC_TICKERS] },
      },
      orderBy: listingOrder,
    });
    const out: PublicTickerRow[] = [];
    for (const ticker of PUBLIC_TICKERS) {
      const profile = STOCK_PROFILES[ticker]!;
      const stock = rows.find((stock) => stock.displayTicker === ticker);
      let price_kobo: string | null = null;
      let price_status: AppPriceStatus = "unavailable";
      let price_as_of: string | null = null;
      let change_24h_bps: number | null = null;
      let line_kobo: string[] = [];
      if (stock) {
        const fields = await this.priceFields(stock, rate, at);
        price_kobo = fields.price_kobo;
        price_status = fields.price_status;
        price_as_of = fields.price_as_of;
        change_24h_bps = fields.change_24h_bps;
        const chart = await this.chart(stock.id, "1D");
        if (chart.status === "ok") line_kobo = chart.points.map((point) => point.price_kobo);
      }
      out.push({
        ticker,
        slug: profile.slug,
        name: profile.name,
        sector: profile.sector,
        logo_path: profile.logoPath ?? "",
        price_kobo,
        price_status,
        price_is_estimate: profile.estimatedPrice,
        price_as_of,
        change_24h_bps,
        line_kobo,
      });
    }
    const asOfValues = out
      .map((row) => row.price_as_of)
      .filter((value): value is string => value !== null)
      .sort();
    return { rows: out, as_of: asOfValues.at(-1) ?? null };
  }

  async get(userId: string, stockId: string): Promise<AppStockDetailDto> {
    const stock = await db.stock.findUnique({ where: { id: stockId } });
    if (!stock) throw new NotFoundException("Stock not found");
    const at = now();
    const rate = await this.displayRate();
    if (!this.inCatalog(stock)) {
      // Outside the catalog only visible when the customer holds it.
      const positions = await positionService.list(userId);
      const held = positions.find(
        (p) =>
          p.stock_id === stock.id &&
          (BigInt(p.raw_owned) > 0n || BigInt(p.raw_reserved) > 0n),
      );
      if (!held) throw new NotFoundException("Stock not found");
    }
    const watched = await db.watchlistEntry.findMany({ where: { userId } });
    const item = await this.listItem(stock, watched.some((entry) => entry.stockId === stock.id), rate, at);
    const profile = profileOf(stock);
    const positions = await positionService.list(userId);
    const held = positions.find(
      (p) => p.stock_id === stock.id && (BigInt(p.raw_owned) > 0n || BigInt(p.raw_reserved) > 0n),
    );
    let yourPosition: AppPositionSummaryDto | null = null;
    if (held) {
      const totalRaw = BigInt(held.raw_owned) + BigInt(held.raw_reserved);
      const value = displayValue(stock, totalRaw, rate, at);
      yourPosition = {
        shares_micro: sharesMicroOf(totalRaw, stock.decimals).toString(),
        value_kobo: value.valueKobo === null ? null : value.valueKobo.toString(),
        price_status: value.status,
      };
    }
    return {
      ...item,
      summary: profile?.summary ?? "",
      your_position: yourPosition,
      earn_product_id: await this.earnProductIdFor(stock.id),
      documents: ["how-shares-are-held"],
    };
  }

  async chart(stockId: string, range: ChartRange): Promise<AppChartDto> {
    const stock = await db.stock.findUnique({ where: { id: stockId } });
    const symbol = stock !== null && this.inCatalog(stock) ? marketSymbol(stock.displayTicker) : null;
    return this.chartFor(stockId, symbol, range, await this.displayRate(), now());
  }

  // Real market history when the stock trades on an exchange and the provider
  // answers; otherwise V3ST's own reference snapshots.
  private async chartFor(
    stockId: string | null,
    symbol: string | null,
    range: ChartRange,
    rate: Rate | null,
    at: Date,
  ): Promise<AppChartDto> {
    if (rate === null) return { range, status: "not_enough_data", points: [], change_bps: null, source: "reference" };
    if (symbol !== null) {
      const market = await marketHistory(symbol, range);
      if (market !== null && market.length >= 2) {
        // History is in dollars; it converts at today's rate.
        const points = market.map((point) => ({
          t: point.t.toISOString(),
          price_kobo: toKobo(point.priceMicroUsd, rate).toString(),
        }));
        return { range, status: "ok", points, change_bps: changeOf(points), source: "market" };
      }
    }
    const series = stockId === null ? [] : await stockHistory.series(stockId, range, at);
    if (series.length < 2) {
      return { range, status: "not_enough_data", points: [], change_bps: null, source: "reference" };
    }
    const points = series.map((point) => ({
      t: point.t.toISOString(),
      price_kobo: toKobo(
        sharePriceFromSnapshot(point.priceMicroUsd, point.basis, point.multiplierWad),
        point.rate ?? rate,
      ).toString(),
    }));
    return { range, status: "ok", points, change_bps: changeOf(points), source: "reference" };
  }

  // Loaded lazily: the Earn service builds on this catalog, so a static import
  // here would make the two modules depend on each other at load time.
  private async earnProductIdFor(stockId: string): Promise<string | null> {
    const { appEarnService } = await import("@/backend/services/app/earn");
    return appEarnService.productIdForStock(stockId);
  }

  async watch(userId: string, stockId: string): Promise<void> {
    const stock = await db.stock.findUnique({ where: { id: stockId } });
    if (!stock || !this.inCatalog(stock)) throw new NotFoundException("Stock not found");
    await db.watchlistEntry.upsert({
      where: { userId_stockId: { userId, stockId } },
      create: { userId, stockId },
      update: {},
    });
  }

  async unwatch(userId: string, stockId: string): Promise<void> {
    await db.watchlistEntry.deleteMany({ where: { userId, stockId } });
  }
}

export const appCatalogService = new AppCatalogService();
