import type { AppStockRefDto } from "@/types/app";

export function matchesStockSearch(
  stock: Pick<AppStockRefDto, "ticker" | "name">,
  query: string,
): boolean {
  const needle = query.toLowerCase();
  return stock.ticker.toLowerCase().startsWith(needle) || stock.name.toLowerCase().includes(needle);
}
