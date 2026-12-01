import Link from "next/link";

import type { StockProfile } from "@/backend/content/stock-profiles";
import { PageHeader } from "@/components/app/page-header";
import { Button, CopyButton } from "@/primitives";
import { moneyText } from "@/primitives/money-text";
import type { AppChartDto, AppStockPriceDto, ChartRange } from "@/types/app";
import { signInHref, stockHref } from "@/utils/app-paths";
import { formatChangeBps, formatLagosDateTime } from "@/utils/format";

import { PriceChart } from "./price-chart";
import { StockMark } from "./stock-mark";

export function PublicStockPage({
  profile,
  price,
  range,
  chart,
  shareUrl,
  jsonLd,
  signedIn,
}: {
  profile: StockProfile & { ticker: string };
  price: AppStockPriceDto | null;
  range: ChartRange;
  chart: AppChartDto | null;
  shareUrl: string;
  jsonLd: object;
  signedIn: boolean;
}) {
  const hasPrice = price?.price_kobo != null;
  const change = price?.change_24h_bps ?? null;
  return (
    <article className="flex flex-col gap-6 pt-4">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
      />
      <PageHeader
        title={profile.name}
        back={signedIn ? { href: "/stocks", label: "Stocks" } : { href: "/#stocks", label: "All companies" }}
        actions={<CopyButton value={shareUrl} label="Copy stock link" />}
      />
      <div className="flex items-center gap-3">
        <StockMark logoPath={profile.logoPath} name={profile.name} size={48} />
        <p className="text-subtle text-sm">{profile.ticker} · {profile.sector}</p>
      </div>
      <section aria-label="Price" className="flex flex-col gap-2 border-y border-stroke py-5">
        <p className="text-subtle text-sm">
          {profile.estimatedPrice ? "Beta estimate" : "Beta reference price"}
        </p>
        <p className="type-app-figure text-heading">{moneyText(price?.price_kobo ?? null)}</p>
        {hasPrice ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {change !== null && (
              <p className={change < 0 ? "text-loss" : "text-gain"}>
                {formatChangeBps(change)} in 24h
              </p>
            )}
            {price?.price_as_of && (
              <p className="text-subtle">
                {price.price_status === "delayed" ? "Delayed" : "As of"}{" "}
                <time dateTime={price.price_as_of}>{formatLagosDateTime(price.price_as_of)}</time>
              </p>
            )}
          </div>
        ) : (
          <p className="text-subtle text-sm">Price unavailable</p>
        )}
      </section>
      <PriceChart range={range} chart={chart} />
      <section aria-label="About" className="flex flex-col gap-2">
        <h2 className="type-app-heading text-heading">About {profile.name}</h2>
        <p className="text-muted-foreground text-[15px] leading-relaxed">{profile.summary}</p>
      </section>
      {signedIn ? (
        <p className="text-muted-foreground text-sm">Stock trading is unavailable right now.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild>
            <Link href={signInHref(stockHref(profile.slug))} prefetch={false}>Sign in to V3ST</Link>
          </Button>
          <span className="text-subtle text-sm">Test money only.</span>
        </div>
      )}
    </article>
  );
}
