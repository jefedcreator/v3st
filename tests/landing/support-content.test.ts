import { expect, it } from "vitest";

import { FAQ_ITEMS, SUPPORT } from "@/components/landing/content";

it("organizes support answers around the beta and avoids repeating the landing FAQ", () => {
  expect(SUPPORT.intro.trim()).not.toBe("");
  expect(SUPPORT.tip).toContain("the email on your account");
  expect(SUPPORT.tip).toContain("activity");
  expect(SUPPORT.groups.length).toBeGreaterThanOrEqual(3);
  expect(SUPPORT.groups.length).toBeLessThanOrEqual(5);
  expect(SUPPORT.groups.map(({ title }) => title)).toEqual(
    expect.arrayContaining(["Getting started", "Money in the beta", "Account & privacy"]),
  );
  expect(SUPPORT.groups.find(({ id }) => id === "beta-money")?.intro).toContain("test money");

  const landingQuestions = FAQ_ITEMS.map(({ question }) => question.toLowerCase());
  for (const group of SUPPORT.groups) {
    expect(group.items.length).toBeGreaterThanOrEqual(3);
    expect(group.items.length).toBeLessThanOrEqual(5);
    if (group.link) {
      expect(group.link.href).toMatch(/^\/(?:waitlist$|signin$|settings$|legal\/)/);
    }

    for (const { question, answer } of group.items) {
      expect(question.trim()).not.toBe("");
      expect(answer.trim()).not.toBe("");
      expect(landingQuestions).not.toContain(question.toLowerCase());
      expect(answer).not.toMatch(/\b(?:guaranteed|returns of|regulated by)\b/i);
      // Beta sign-in is open to any verified email (PRODUCT.md on main), so
      // support must not tell customers they need an invitation first.
      expect(`${question} ${answer}`).not.toMatch(/\binvit\w*/i);
      expect(answer.replace(/\b(?:no|never) real money\b/gi, "")).not.toMatch(/\breal money\b/i);
      if (/\b(?:money|naira|withdraw\w*|payout\w*)\b/i.test(answer)) {
        expect(group.intro).toContain("test money");
      }
    }
  }
});
