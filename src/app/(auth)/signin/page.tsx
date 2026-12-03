import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { env } from "@/env";
import { needsPrivyWallet } from "@/backend/services/privy";
import { paystackCashConfigured } from "@/backend/services/ramp/paystack/config";
import { Logo } from "@/components/logo";
import { Badge } from "@/primitives";
import { SigninPanel } from "@/components/app/signin/signin-panel";
import { getCurrentCustomer } from "@/server/app/session";
import { safeNext } from "@/utils/app-paths";

export const metadata: Metadata = {
  title: "Sign in · V3ST",
};

export default async function SigninPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; "signed-out"?: string }>;
}) {
  const params = await searchParams;
  const next = params.next ?? null;
  const user = await getCurrentCustomer();
  const refreshWalletClaim = user !== null && needsPrivyWallet(user) && paystackCashConfigured();
  if (user !== null && !refreshWalletClaim) {
    redirect(safeNext(next));
  }
  const signedOut = params["signed-out"] === "1";
  return (
    <div className="flex flex-col gap-8">
      <div className="flex items-center gap-2.5">
        <Logo className="text-[22px]" />
        <Badge>Beta</Badge>
      </div>
      <SigninPanel
        mode={env.PRIVY_MODE}
        appId={env.PRIVY_APP_ID ?? null}
        next={next}
        signedOut={signedOut}
        refreshWalletClaim={refreshWalletClaim}
      />
      <p className="text-muted-foreground text-sm">
        Trouble signing in?{" "}
        <Link href="/support" className="text-gain underline underline-offset-4">
          Contact support
        </Link>
      </p>
    </div>
  );
}
