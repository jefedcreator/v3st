import type { Metadata } from "next";

import { stockProfileBySlug } from "@/backend/content/stock-profiles";
import { env } from "@/env";
import { stockHref } from "@/utils/app-paths";

export const STOCK_CARD_SIZE = { width: 1200, height: 630 };

export function stockUrl(slug: string): string {
  return new URL(stockHref(slug), env.NEXT_PUBLIC_APP_URL).href;
}

export function stockMetadata(slug: string): Metadata {
  const profile = stockProfileBySlug(slug);
  if (!profile?.logoPath) return { title: "Stock · V3ST" };

  const title = `${profile.name} (${profile.ticker}) · V3ST`;
  const description = profile.summary;
  const url = stockUrl(profile.slug);
  const image = {
    url: `${url}/og`,
    alt: `${profile.name} (${profile.ticker}) · ${profile.sector} · V3ST beta`,
    ...STOCK_CARD_SIZE,
  };

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { type: "website", siteName: "V3ST", url, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}
