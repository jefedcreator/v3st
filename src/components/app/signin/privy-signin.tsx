"use client";

import { useRouter } from "next/navigation";
import * as React from "react";
import {
  getIdentityToken,
  PrivyProvider,
  useCreateWallet,
  useIdentityToken,
  useLoginWithEmail,
  usePrivy,
  useUser,
} from "@privy-io/react-auth";
import { baseSepolia } from "viem/chains";

import { appApi } from "@/utils/app-api";
import { afterSignInPath } from "@/utils/app-paths";
import { hasEmbeddedEthereumWallet } from "@/utils/privy-wallet";
import {
  Button,
  Input,
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
  Label,
} from "@/primitives";
import { canResend, getPrivySigninTokens, isValidEmail, signinErrorMessage } from "./signin";

type PrivySigninProps = {
  appId: string;
  next: string | null;
  signedOut: boolean;
  refreshWalletClaim: boolean;
};

export default function PrivySignin(props: PrivySigninProps) {
  return (
    <PrivyProvider
      appId={props.appId}
      config={{
        loginMethods: ["email"],
        defaultChain: baseSepolia,
        supportedChains: [baseSepolia],
        // The headless email flow creates the wallet explicitly after login.
        embeddedWallets: { ethereum: { createOnLogin: "off" } },
      }}
    >
      <PrivyFlow {...props} />
    </PrivyProvider>
  );
}

function PrivyFlow({ next, signedOut, refreshWalletClaim }: PrivySigninProps) {
  const { ready, authenticated, logout, getAccessToken } = usePrivy();
  const { user, refreshUser } = useUser();
  const { identityToken } = useIdentityToken();
  const { sendCode, loginWithCode } = useLoginWithEmail();
  const { createWallet } = useCreateWallet();
  const router = useRouter();

  const [email, setEmail] = React.useState("");
  const [code, setCode] = React.useState("");
  const [sentAt, setSentAt] = React.useState<number | null>(null);
  const [stage, setStage] = React.useState<"email" | "code">("email");
  const [error, setError] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState<"send-code" | "sign-in" | "start-over" | null>(null);
  const [finishError, setFinishError] = React.useState<string | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const finishAttempted = React.useRef(false);
  const createdWalletThisSession = React.useRef(false);
  const busy = pending !== null;

  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // After a V3ST sign-out, a stored Privy session must never sign anyone back
  // in: log it out first, and only then allow the token exchange. Without the
  // signed-out flag a stored session is a welcome shortcut back in.
  const [storedSessionCleared, setStoredSessionCleared] = React.useState(!signedOut);
  React.useEffect(() => {
    if (storedSessionCleared || !ready) return;
    let cancelled = false;
    void (async () => {
      try {
        if (authenticated) await logout();
        if (!cancelled) {
          setError(null);
          setStoredSessionCleared(true);
        }
      } catch {
        if (!cancelled) {
          setError("We couldn't clear your previous sign-in. Refresh the page to try again.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storedSessionCleared, ready, authenticated, logout]);

  // Finish provisioning before the token exchange navigates away from Privy.
  const finishSignIn = React.useCallback(async () => {
    if (
      !storedSessionCleared ||
      !ready ||
      !authenticated ||
      user === null ||
      finishAttempted.current
    ) return;
    finishAttempted.current = true;
    setPending("sign-in");
    setFinishError(null);
    if (!hasEmbeddedEthereumWallet(user)) {
      createdWalletThisSession.current = true;
      try {
        await createWallet();
      } catch {
        // Another tab or a retried request may have already created it.
        const currentUser = await refreshUser().catch(() => null);
        if (currentUser?.id !== user.id || !hasEmbeddedEthereumWallet(currentUser)) {
          setFinishError("We couldn't finish setting up your account.");
          setPending(null);
          return;
        }
      }
    }
    try {
      const tokens = await getPrivySigninTokens(
        getAccessToken,
        refreshWalletClaim || createdWalletThisSession.current ? null : identityToken,
        getIdentityToken,
      );
      const res = await appApi.auth.privy(tokens);
      router.replace(afterSignInPath(res.next_step, next));
    } catch (caught) {
      setFinishError(signinErrorMessage(caught, "We couldn't finish signing you in."));
      setPending(null);
    }
  }, [
    storedSessionCleared,
    ready,
    authenticated,
    user,
    createWallet,
    refreshUser,
    getAccessToken,
    identityToken,
    refreshWalletClaim,
    next,
    router,
  ]);

  React.useEffect(() => {
    void finishSignIn();
  }, [finishSignIn]);

  async function requestCode() {
    if (busy || !ready || !storedSessionCleared || authenticated || !isValidEmail(email)) return;
    if (stage === "code" && (sentAt === null || !canResend(sentAt, Date.now()))) return;
    finishAttempted.current = false;
    setPending("send-code");
    setError(null);
    try {
      await sendCode({ email });
      setCode("");
      setSentAt(Date.now());
      setStage("code");
    } catch (caught) {
      setError(signinErrorMessage(caught, "We couldn't send a code. Please try again."));
    } finally {
      setPending(null);
    }
  }

  async function onCode(event: React.FormEvent) {
    event.preventDefault();
    if (busy || code.length !== 6) return;
    setPending("sign-in");
    setError(null);
    try {
      await loginWithCode({ code });
    } catch (caught) {
      setCode("");
      setError(signinErrorMessage(caught));
      setPending(null);
    }
  }

  async function onStartOver() {
    setPending("start-over");
    try {
      await logout();
      createdWalletThisSession.current = false;
      setStage("email");
      setCode("");
      setSentAt(null);
      setError(null);
      setFinishError(null);
    } catch {
      setFinishError("We couldn't restart sign-in. Please try again.");
    } finally {
      setPending(null);
    }
  }

  const errorId = "signin-error";

  if (finishError !== null) {
    return (
      <div className="flex flex-col gap-4">
        <PrivyError id={errorId} error={finishError} />
        {authenticated && user !== null && (
          <Button
            type="button"
            disabled={busy || !ready}
            onClick={() => {
              finishAttempted.current = false;
              void finishSignIn();
            }}
          >
            Try again
          </Button>
        )}
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void onStartOver()}>
          {pending === "start-over" ? "Starting over…" : "Start over"}
        </Button>
      </div>
    );
  }

  if (authenticated && storedSessionCleared) {
    return <p role="status" className="text-muted-foreground text-sm">Signing you in…</p>;
  }

  if (stage === "email") {
    return (
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void requestCode();
        }}
        noValidate
      >
        <div className="flex flex-col gap-2">
          <Label htmlFor="signin-email">Email</Label>
          <Input
            id="signin-email"
            type="email"
            autoComplete="email"
            inputMode="email"
            value={email}
            disabled={busy}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? errorId : undefined}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <Button
          type="submit"
          disabled={!isValidEmail(email) || busy || !ready || !storedSessionCleared}
        >
          {pending === "send-code" ? "Sending…" : "Send code"}
        </Button>
        <PrivyError id={errorId} error={error} />
      </form>
    );
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={onCode} noValidate>
      <div className="flex flex-col gap-2">
        <Label htmlFor="signin-code">Code</Label>
        <InputOTP
          id="signin-code"
          maxLength={6}
          autoComplete="one-time-code"
          value={code}
          disabled={busy}
          onChange={setCode}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? errorId : undefined}
        >
          <InputOTPGroup>
            <InputOTPSlot index={0} />
            <InputOTPSlot index={1} />
            <InputOTPSlot index={2} />
          </InputOTPGroup>
          <InputOTPGroup>
            <InputOTPSlot index={3} />
            <InputOTPSlot index={4} />
            <InputOTPSlot index={5} />
          </InputOTPGroup>
        </InputOTP>
      </div>
      <Button type="submit" disabled={code.length !== 6 || busy}>
        {pending === "sign-in" ? "Signing you in…" : "Sign in"}
      </Button>
      <div className="flex items-center justify-between">
        <Button
          type="button"
          variant="link"
          size="sm"
          disabled={sentAt === null || !canResend(sentAt, now) || busy}
          onClick={() => void requestCode()}
        >
          {pending === "send-code" ? "Sending…" : "Send a new code"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            setStage("email");
            setCode("");
            setError(null);
          }}
        >
          Use a different email
        </Button>
      </div>
      <PrivyError id={errorId} error={error} />
    </form>
  );
}

function PrivyError({ id, error }: { id: string; error: string | null }) {
  if (error === null) return null;
  return (
    <p id={id} role="status" aria-live="polite" className="text-loss text-sm">
      {error}
    </p>
  );
}
