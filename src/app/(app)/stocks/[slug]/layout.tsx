import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import { cuidSchema } from "@/backend/validators/index.validator";
import { readStock, readStockAlias, readStockListing } from "@/server/app/reads";
import { getCurrentCustomer } from "@/server/app/session";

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
    if (!cuidSchema.safeParse(slug).success) notFound();
    if ((await readStockAlias(slug)) !== null) return children;
  }

  const user = await getCurrentCustomer();
  if (user === null) notFound();

  const id = profile ? (await readStockListing(profile.ticker))?.id : slug;
  if (id === undefined || (await readStock(user, id)) === undefined) notFound();
  return children;
}
