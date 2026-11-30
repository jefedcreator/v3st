import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import AppNotFound from "@/app/(app)/not-found";
import { SiteFooter } from "@/components/landing/site-footer";

it("links to support and both FAQ sections from the shared footer", () => {
  const html = renderToStaticMarkup(createElement(SiteFooter));
  expect(html).toContain('href="/support"');
  expect(html).toContain('href="/support#faqs"');
  expect(html).toContain('href="/#faq"');
});

it("offers support when an app page cannot be found", () => {
  const html = renderToStaticMarkup(createElement(AppNotFound));
  expect(html).toContain('href="/home"');
  expect(html).toContain('href="/support"');
});

it("links to support from Settings, sign-in and the waitlist", () => {
  for (const path of [
    "src/components/app/settings/settings-page.tsx",
    "src/app/(auth)/signin/page.tsx",
    "src/app/(marketing)/waitlist/page.tsx",
  ]) {
    expect(readFileSync(path, "utf8")).toContain('href="/support"');
  }
});
