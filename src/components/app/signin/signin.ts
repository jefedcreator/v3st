import { AppApiError } from "@/utils/app-api";

export function signinErrorMessage(
  error: unknown,
  fallback = "That code didn't work. Check it and try again.",
): string {
  return error instanceof AppApiError ? error.message : fallback;
}

type ReadToken = () => Promise<string | null>;

export async function getPrivySigninTokens(
  getAccessToken: ReadToken,
  identityToken: string | null,
  getIdentityToken: ReadToken,
) {
  const accessToken = await getAccessToken();
  if (!accessToken) throw new Error("Missing access credentials");

  // Privy can issue both tokens at login. Its identity-token getter makes a
  // separate user request, which is only needed when no token was issued yet.
  const currentIdentityToken = identityToken ?? (await getIdentityToken());
  if (!currentIdentityToken) throw new Error("Missing identity credentials");

  return { access_token: accessToken, identity_token: currentIdentityToken };
}

export function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// A code can be re-sent every 30 seconds.
export function canResend(sentAt: number, now: number): boolean {
  return now - sentAt >= 30_000;
}
