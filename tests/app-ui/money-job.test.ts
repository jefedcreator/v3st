import { expect, it } from "vitest";

import { paystackCheckoutHref } from "@/utils/paystack-checkout";
import { nextIdempotencyKey } from "@/hooks/app/idempotency";

// Review Focus 1: a retry after a dropped response reuses the key, so exactly
// one order or withdrawal results and no wrong-PIN count is used up.
it("pins the retry key", () => {
  const make = () => "k2";
  expect(nextIdempotencyKey("k1", "retry", make)).toBe("k1");
  expect(nextIdempotencyKey("k1", "new_preview", make)).toBe("k2");
  expect(nextIdempotencyKey("k1", "done", make)).toBe("k2");
});

it("accepts a Paystack checkout URL and preserves its path and query", () => {
  const href = "https://checkout.paystack.com/example?flow=test";
  expect(paystackCheckoutHref(href)).toBe(href);
});

it.each([
  undefined,
  "/checkout",
  "//checkout.paystack.com/example",
  "http://checkout.paystack.com/example",
  "https://checkout.paystack.com:444/example",
  "https://checkout.paystack.com.evil.example/",
  "https://checkout.paystack.com@evil.example/",
  "https://user:password@checkout.paystack.com/example",
  "blob:https://checkout.paystack.com/example",
  "javascript:alert(1)",
])("rejects an invalid checkout destination (%s)", (href) => {
  expect(paystackCheckoutHref(href)).toBeNull();
});
