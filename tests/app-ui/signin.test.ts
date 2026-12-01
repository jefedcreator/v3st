import { expect, it, vi } from "vitest";

import { AppApiError } from "@/utils/app-api";
import {
  canResend,
  getPrivySigninTokens,
  isValidEmail,
  signinErrorMessage,
} from "@/components/app/signin/signin";

it("shows the API's copy, or the code message for Privy failures", () => {
  const missingEmail = new AppApiError("Sign in with an email address.", 403, "NOT_ALLOWED");
  expect(signinErrorMessage(missingEmail)).toBe("Sign in with an email address.");
  expect(signinErrorMessage(new Error("privy: invalid code"))).toBe(
    "That code didn't work. Check it and try again.",
  );
});

it("keeps a session failure distinct from a code failure and preserves API messages", () => {
  const fallback = "We couldn't finish signing you in.";
  const failedExchange = new AppApiError("Sign-in token expired", 401, "LOGIN_EXPIRED");
  expect(signinErrorMessage(new Error("Missing identity credentials"), fallback)).toBe(fallback);
  expect(signinErrorMessage(failedExchange, fallback)).toBe("Sign-in token expired");
});

it("uses the identity token issued at login when the separate user request would fail", async () => {
  const getAccessToken = vi.fn().mockResolvedValue("access-token");
  const getIdentityToken = vi.fn().mockRejectedValue(new Error("User request failed"));

  await expect(getPrivySigninTokens(getAccessToken, "identity-token", getIdentityToken)).resolves.toEqual({
    access_token: "access-token",
    identity_token: "identity-token",
  });
  expect(getIdentityToken).not.toHaveBeenCalled();
});

it("fetches an identity token when Privy has not published one", async () => {
  const getAccessToken = vi.fn().mockResolvedValue("access-token");
  const getIdentityToken = vi.fn().mockResolvedValue("refreshed-identity-token");

  await expect(getPrivySigninTokens(getAccessToken, null, getIdentityToken)).resolves.toEqual({
    access_token: "access-token",
    identity_token: "refreshed-identity-token",
  });
  expect(getIdentityToken).toHaveBeenCalledOnce();
});

it("requires both Privy credentials for the session exchange", async () => {
  const getAccessToken = vi.fn().mockResolvedValue(null);
  const getIdentityToken = vi.fn().mockResolvedValue(null);

  await expect(
    getPrivySigninTokens(getAccessToken, "identity-token", getIdentityToken),
  ).rejects.toThrow("Missing access credentials");
  expect(getIdentityToken).not.toHaveBeenCalled();

  getAccessToken.mockResolvedValue("access-token");
  await expect(getPrivySigninTokens(getAccessToken, null, getIdentityToken)).rejects.toThrow(
    "Missing identity credentials",
  );
});

it("validates emails and paces resends at 30 seconds", () => {
  expect(isValidEmail("ada@v3st.test")).toBe(true);
  expect(isValidEmail("ada")).toBe(false);
  expect(canResend(0, 29_999)).toBe(false);
  expect(canResend(0, 30_000)).toBe(true);
});
