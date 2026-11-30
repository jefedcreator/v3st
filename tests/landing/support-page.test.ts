import { existsSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import SupportPage, { metadata } from "@/app/(marketing)/support/page";
import { SUPPORT } from "@/components/landing/content";

it("publishes beta help in the signed-out marketing layout", () => {
  expect(existsSync("src/app/(marketing)/support/page.tsx")).toBe(true);
  expect(existsSync("src/app/(app)/support")).toBe(false);
  expect(metadata.title).toBe("Support · V3ST");
  expect(metadata.robots).toEqual({ index: false, follow: false });

  const html = renderToStaticMarkup(createElement(SupportPage));
  expect(html).toContain("How can we help?");
  expect(html.match(/href="mailto:support@interacti.xyz\?subject=V3ST%20support"/g)).toHaveLength(2);
  expect(html).toContain('id="faqs"');
  expect(html).toContain("Still need help?");
  const answers = SUPPORT.groups.flatMap(({ items }) => items.map(({ answer }) => answer));
  expect(html.match(/<details/g)).toHaveLength(answers.length);
  for (const answer of answers) {
    expect(html).toContain(renderToStaticMarkup(createElement("p", { className: "faq-answer" }, answer)));
  }
});
