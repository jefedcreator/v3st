import type { Prisma, Stock } from "@/server/prisma";
import { db } from "@/server/db";
import type { StockDto } from "@/types/dto";
import { PUBLIC_TICKERS } from "@/backend/content/stock-profiles";
import { fetchStocksCatalog } from "@/backend/services/stocks/base-stocks-client";
import { coinbaseNav } from "@/backend/services/stocks/coinbase-nav";
import { standInFor, type ReferenceStock } from "@/backend/services/stocks/reference";
import { stockHistory } from "@/backend/services/stocks/history";
import { ratesService } from "@/backend/services/rates";
import type { Rate } from "@/utils/money";
import { fromDbRaw, toDbRaw } from "@/utils/asset-units";
import { BadRequestException, NotFoundException, UnprocessableEntityException } from "@/utils/exceptions";
import { formatMinor } from "@/utils/money";

type ReferenceQuote = Pick<ReferenceStock,
  "assetKey" | "referencePriceMicroUsd" | "referenceBasis" | "referenceAsOf" | "multiplierWad"
>;

export function isTestnetStock(stock: Stock): boolean {
  return stock.chain === "testnet" && stock.networkId !== null;
}

function toDto(stock: Stock): StockDto {
  return {
    id: stock.id,
    symbol: stock.symbol,
    name: stock.name,
    chain: stock.chain,
    decimals: stock.decimals,
    price_usdc: formatMinor(stock.simPriceMicroUsdc),
    simulated: true,
    asset_key: stock.assetKey,
    kind: stock.kind,
    rights: stock.rightsSummary,
    paused: stock.paused,
    delisted: stock.delisted,
    multiplier_wad: fromDbRaw(stock.multiplierWad).toString(),
    reference_price_usdc:
      stock.referencePriceMicroUsd === null ? null : formatMinor(stock.referencePriceMicroUsd),
    reference_basis: stock.referenceBasis,
    reference_as_of: stock.referenceAsOf?.toISOString() ?? null,
    provenance: stock.provenance,
    stand_in_for: standInFor(stock),
    tradable: stock.enabled && !stock.paused && !stock.delisted && stock.assetKey !== null,
  };
}

class StockService {
  async list(): Promise<StockDto[]> {
    const stocks = await db.stock.findMany({
      where: { enabled: true },
      orderBy: { symbol: "asc" },
    });
    return stocks.map(toDto);
  }

  async listAll(): Promise<StockDto[]> {
    const stocks = await db.stock.findMany({ orderBy: { symbol: "asc" } });
    return stocks.map(toDto);
  }

  async get(id: string): Promise<Stock> {
    const stock = await db.stock.findUnique({ where: { id } });
    if (!stock?.enabled) {
      throw new UnprocessableEntityException("Stock unavailable", "STOCK_UNAVAILABLE");
    }
    return stock;
  }

  // Catalog detail: unknown IDs are 404; paused/delisted rows stay visible with
  // their flags so clients can explain why quoting is unavailable.
  async getDto(id: string): Promise<StockDto> {
    const stock = await db.stock.findUnique({ where: { id } });
    if (!stock) {
      throw new NotFoundException("Stock not found", "NOT_FOUND");
    }
    return toDto(stock);
  }

  async upsertCatalog(stocks: Prisma.StockCreateInput[]): Promise<void> {
    for (const stock of stocks) {
      if (!stock.assetKey) {
        throw new BadRequestException("Catalog rows require an assetKey");
      }
      await db.stock.upsert({
        where: { assetKey: stock.assetKey },
        create: stock,
        update: stock,
      });
    }
  }

  async syncBetaReference(): Promise<void> {
    const [references, otherStock] = await Promise.all([
      coinbaseNav.read(PUBLIC_TICKERS),
      db.stock.findFirst({
        where: {
          chain: "basesepolia",
          enabled: true,
          OR: [{ displayTicker: null }, { displayTicker: { notIn: [...PUBLIC_TICKERS] } }],
        },
        select: { id: true },
      }),
    ]);
    await this.syncReference(references);
    if (otherStock) {
      const assetKeys = new Set(references.map((reference) => reference.assetKey));
      const otherReferences = (await fetchStocksCatalog()).filter((reference) => !assetKeys.has(reference.assetKey));
      await this.syncReference(otherReferences);
    }
  }

  // Update prices together after obtaining the observations. Match existing rows
  // by their asset key or their Base Sepolia stand-in's reference asset key.
  async syncReference(observations?: readonly ReferenceQuote[]): Promise<{ updated: number; skipped: number }> {
    const references = observations ?? await fetchStocksCatalog();
    let updated = 0;
    let skipped = 0;
    const updatedIds: string[] = [];
    await db.$transaction(async (tx) => {
      for (const reference of references) {
        const data = {
          referencePriceMicroUsd: reference.referencePriceMicroUsd,
          referenceBasis: reference.referenceBasis,
          referenceAsOf: reference.referenceAsOf,
          multiplierWad: toDbRaw(reference.multiplierWad),
        };
        const byAsset = await tx.stock.updateMany({ where: { assetKey: reference.assetKey }, data });
        const byStandIn = await tx.stock.updateMany({
          where: { provenance: { path: ["standInFor"], equals: reference.assetKey } },
          data,
        });
        const count = byAsset.count + byStandIn.count;
        if (count === 0) {
          skipped += 1;
        } else {
          updated += count;
          const rows = await tx.stock.findMany({
            where: {
              OR: [
                { assetKey: reference.assetKey },
                { provenance: { path: ["standInFor"], equals: reference.assetKey } },
              ],
            },
            select: { id: true },
          });
          updatedIds.push(...rows.map((row) => row.id));
        }
      }
    });
    // After the update transaction, keep one price snapshot per updated row that
    // has a price and a time, at the current payout rate (null when rates are down).
    if (updatedIds.length > 0) {
      let rate: Rate | null = null;
      try {
        rate = (await ratesService.display()).payoutRate;
      } catch {
        rate = null;
      }
      await db.$transaction(async (tx) => {
        for (const id of updatedIds) {
          const row = await tx.stock.findUnique({ where: { id } });
          if (row?.referencePriceMicroUsd != null && row.referenceBasis && row.referenceAsOf) {
            await stockHistory.record(
              tx,
              row.id,
              {
                priceMicroUsd: row.referencePriceMicroUsd,
                basis: row.referenceBasis,
                asOf: row.referenceAsOf,
                multiplierWad: fromDbRaw(row.multiplierWad),
              },
              rate,
            );
          }
        }
      });
    }
    return { updated, skipped };
  }
}

export const stockService = new StockService();
