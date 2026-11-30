import Link from "next/link";
import type { ReactNode } from "react";

import { AppProviders } from "@/components/app/app-providers";
import { AppChrome } from "@/components/app/chrome/app-chrome";
import { Logo } from "@/components/logo";
import { Badge } from "@/primitives/badge";
import { getCurrentCustomer } from "@/server/app/session";
import { readSession } from "@/server/app/reads";

// Pages check their own session requirements. Only signed-in customers mount
// account navigation and the event stream.
export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await getCurrentCustomer();
  if (user === null) {
    return (
      <div className="mx-auto flex min-h-dvh w-full max-w-[720px] flex-col px-4 pb-12 md:px-8">
        <a href="#app-main" className="skip-link">Skip to content</a>
        <header className="flex h-14 items-center border-b border-stroke">
          <Link href="/" className="flex min-h-11 items-center gap-2.5 rounded-full">
            <Logo />
            <Badge>Beta</Badge>
          </Link>
        </header>
        <main id="app-main" tabIndex={-1}>
          {children}
        </main>
      </div>
    );
  }
  const session = await readSession(user);
  return (
    <AppProviders session={session} live>
      <AppChrome>{children}</AppChrome>
    </AppProviders>
  );
}
