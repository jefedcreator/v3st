import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import { readStock, readStockAlias, readStockListing } from "@/server/app/reads";
import { getCurrentCustomer } from "@/server/app/session";

//codex resume 01a2331e-1963-7f40-be51-98ded49791a7

export default async function StockDetailLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}) {
  // Resolve missing and private stocks before the route fallback starts streaming.
  const { slug } = await params;
  const profile = stockProfileBySlug(slug);
  if (profile?.logoPath != null) return children;
  if (!profile) {
    if ((await readStockAlias(slug)) !== null) return children;
  }

  const user = await getCurrentCustomer();
  if (user === null) notFound();

  const id = profile ? (await readStockListing(profile.ticker))?.id : slug;
  if (id === undefined || (await readStock(user, id)) === undefined) notFound();
  return children;
}
