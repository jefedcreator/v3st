"use client";

import type { TickMarkType, Time, UTCTimestamp } from "lightweight-charts";
import { usePathname, useRouter } from "next/navigation";
import * as React from "react";

import { Tabs, TabsList, TabsTrigger } from "@/primitives";
import type { AppChartDto, ChartRange } from "@/types/app";
import { CHART_RANGES, CHART_RANGE_PERIODS, withChartRange } from "@/utils/chart-range";
import { cn } from "@/utils/cn";
import { formatChangeBps, formatNaira } from "@/utils/format";

const INTRADAY: ReadonlySet<ChartRange> = new Set(["1D", "1W", "1M"]);

function lagos(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-NG", { timeZone: "Africa/Lagos", ...options });
}

// The series passes UTC timestamps in seconds.
function dateOf(time: Time): Date {
  return new Date(Number(time) * 1_000);
}

// Whole naira on the axis once prices reach four figures, so it stays narrow.
function nairaOf(price: number): string {
  const kobo = price >= 1_000 ? Math.round(price) * 100 : Math.round(price * 100);
  return formatNaira(String(kobo));
}

// #rrggbb tokens with an alpha channel for the area fill.
function withAlpha(hex: string, alpha: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  return `${hex}${Math.round(alpha * 255).toString(16).padStart(2, "0")}`;
}

function seriesData(points: AppChartDto["points"]) {
  return points.map((point) => ({
    time: Math.floor(Date.parse(point.t) / 1_000) as UTCTimestamp,
    value: Number(BigInt(point.price_kobo)) / 100,
  }));
}

// TradingView Lightweight Charts, loaded on the client only. Colours come from
// the design tokens on the container.
function ChartCanvas({ chart, label }: { chart: AppChartDto; label: string }) {
  const container = React.useRef<HTMLDivElement>(null);
  const up = chart.change_bps === null || chart.change_bps >= 0;

  React.useEffect(() => {
    const element = container.current;
    if (element === null) return;
    let disposed = false;
    let remove: (() => void) | null = null;

    void import("lightweight-charts").then((charts) => {
      if (disposed) return;
      const styles = getComputedStyle(element);
      const token = (name: string) => styles.getPropertyValue(name).trim();
      const line = token(up ? "--color-gain" : "--color-loss");
      const subtle = token("--color-subtle");
      const intraday = INTRADAY.has(chart.range);
      const crosshairLine = {
        color: subtle,
        style: charts.LineStyle.Dashed,
        labelBackgroundColor: token("--color-surface-raised"),
      };

      const api = charts.createChart(element, {
        autoSize: true,
        layout: {
          background: { type: charts.ColorType.Solid, color: "transparent" },
          textColor: subtle,
          fontFamily: styles.fontFamily,
          fontSize: 11,
          attributionLogo: true,
        },
        grid: { vertLines: { visible: false }, horzLines: { color: token("--color-stroke") } },
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
        timeScale: {
          borderVisible: false,
          timeVisible: intraday,
          secondsVisible: false,
          fixLeftEdge: true,
          fixRightEdge: true,
          tickMarkFormatter: (time: Time, type: TickMarkType) => {
            const date = dateOf(time);
            if (type === charts.TickMarkType.Year) return lagos({ year: "numeric" }).format(date);
            if (type === charts.TickMarkType.Month) return lagos({ month: "short" }).format(date);
            if (type === charts.TickMarkType.DayOfMonth) return lagos({ day: "numeric", month: "short" }).format(date);
            return lagos({ hour: "numeric", minute: "2-digit" }).format(date);
          },
        },
        crosshair: { mode: charts.CrosshairMode.Magnet, vertLine: crosshairLine, horzLine: crosshairLine },
        localization: {
          priceFormatter: nairaOf,
          timeFormatter: (time: Time) =>
            lagos(
              intraday
                ? { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }
                : { day: "numeric", month: "short", year: "numeric" },
            ).format(dateOf(time)),
        },
        // The page scrolls past the chart; the crosshair still follows touch.
        handleScroll: { mouseWheel: false, pressedMouseMove: false, horzTouchDrag: false, vertTouchDrag: false },
        handleScale: false,
      });
      const series = api.addSeries(charts.AreaSeries, {
        lineColor: line,
        lineWidth: 2,
        topColor: withAlpha(line, 0.28),
        bottomColor: withAlpha(line, 0),
        crosshairMarkerBackgroundColor: line,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      series.setData(seriesData(chart.points));
      api.timeScale().fitContent();
      remove = () => api.remove();
    });

    return () => {
      disposed = true;
      remove?.();
    };
  }, [chart, up]);

  return <div ref={container} role="img" aria-label={label} className="h-56 w-full" />;
}

// The price chart and its range tabs. The range lives in the URL (?range=),
// so a shared link opens on the same range and its metadata describes it.
export function PriceChart({ range, chart }: { range: ChartRange; chart: AppChartDto | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = React.useTransition();
  const [shownRange, setShownRange] = React.useOptimistic(range);

  function selectRange(next: ChartRange) {
    startTransition(() => {
      setShownRange(next);
      router.replace(withChartRange(pathname, next), { scroll: false });
    });
  }

  const ready = chart !== null && chart.status === "ok" && chart.points.length >= 2;
  const up = chart?.change_bps === null || (chart?.change_bps ?? 0) >= 0;

  return (
    <section aria-label="Price chart" aria-busy={pending} className="flex flex-col gap-3">
      <Tabs value={shownRange} onValueChange={(value) => selectRange(value as ChartRange)}>
        {/* Six 44px targets fit a 320px phone only edge to edge. */}
        <TabsList aria-label="Price range" className="w-full gap-0.5">
          {CHART_RANGES.map((r) => (
            <TabsTrigger key={r} value={r} className="min-w-11 px-0">
              {r}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className={cn("flex flex-col gap-1 transition-opacity", pending && "opacity-50")}>
        {chart === null && (
          <p className="text-muted-foreground text-sm">The chart isn&apos;t available right now.</p>
        )}
        {chart !== null && !ready && (
          <p className="text-muted-foreground text-sm">
            No price history for this range right now.
          </p>
        )}
        {ready && (
          <>
            <ChartCanvas
              chart={chart}
              label={`Price over ${CHART_RANGE_PERIODS[chart.range]}, from ${formatNaira(chart.points[0]!.price_kobo)} to ${formatNaira(chart.points[chart.points.length - 1]!.price_kobo)}`}
            />
            <p
              className={cn(
                "text-sm tabular-nums",
                chart.change_bps === null ? "text-muted-foreground" : up ? "text-gain" : "text-loss",
              )}
            >
              {chart.change_bps === null
                ? "Change unavailable"
                : `${formatChangeBps(chart.change_bps)} over ${CHART_RANGE_PERIODS[chart.range]}`}
            </p>
            <p className="text-subtle text-[13px]">
              {chart.source === "market"
                ? "Market prices from Twelve Data, in naira at today's rate."
                : "V3ST reference prices."}
            </p>
          </>
        )}
      </div>
    </section>
  );
}
