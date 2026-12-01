import { Skeleton } from "@/primitives";
import { getCurrentCustomer } from "@/server/app/session";
import { CHART_RANGES } from "@/utils/chart-range";
import { cn } from "@/utils/cn";

export default async function StockDetailLoading() {
  const customer = (await getCurrentCustomer()) !== null;
  return (
    <>
      <p className="sr-only" role="status">
        Loading stock details…
      </p>
      <div className="flex flex-col gap-6 pt-4" aria-hidden="true">
        <div className="flex items-center gap-3 pt-4">
          <Skeleton className="size-11 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1">
            <Skeleton className="h-7 w-40 max-w-full sm:w-52" />
          </div>
          <Skeleton className="size-11 shrink-0 rounded-full" />
        </div>

        <div className="flex items-center gap-3">
          <Skeleton className="size-12 shrink-0 rounded-full" />
          <Skeleton className="h-4 w-32" />
        </div>

        <div
          className={cn(
            "flex flex-col",
            customer ? "gap-1" : "gap-2 border-y border-stroke py-5",
          )}
        >
          {!customer && <Skeleton className="h-5 w-28" />}
          <Skeleton className="h-11 w-44" />
          <Skeleton className="h-5 w-36" />
          {customer && <Skeleton className="h-5 w-24" />}
        </div>

        <div className="flex flex-col gap-3">
          <div className="bg-muted grid h-[52px] grid-cols-6 place-items-center gap-0.5 rounded-full p-1">
            {CHART_RANGES.map((range) => (
              <Skeleton key={range} className="h-3 w-5 rounded-full" />
            ))}
          </div>
          <div className="flex flex-col gap-1">
            <Skeleton className="h-56 w-full" />
            <Skeleton className="h-5 w-36" />
            <Skeleton className="h-[18px] w-56 max-w-full" />
          </div>
        </div>

        {customer && (
          <>
            <div className="flex flex-col gap-1">
              <Skeleton className="h-6 w-28" />
              <Skeleton className="h-5 w-24" />
            </div>
            <Skeleton className="h-11 w-24 rounded-full" />
          </>
        )}
        <div className={cn("flex flex-col", customer ? "gap-1" : "gap-2")}>
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
        {!customer && <Skeleton className="h-11 w-36 rounded-full" />}
      </div>
    </>
  );
}
