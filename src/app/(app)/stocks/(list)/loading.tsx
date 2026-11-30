import { AppSkeleton } from "@/components/app/app-skeleton";

// Keep the list's loading boundary off detail routes so they can send HTTP redirects and 404s.
export default function StocksLoading() {
  return <AppSkeleton variant="list" />;
}
