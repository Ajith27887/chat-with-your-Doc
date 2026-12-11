"use client";

import Script from "next/script";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getAuthConfig, getMe, signInWithGoogle } from "@/lib/api";

// Only same-site paths, so ?next= can't send the user to another site.
function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
}

// Google's button. With Google-only auth, the first sign-in creates the
// account, so sign-up and log-in differ only in the button text.
export function GoogleSignIn({ mode }: { mode: "signin" | "signup" }) {
  const router = useRouter();
  const next = safeNext(useSearchParams().get("next"));
  const buttonRef = useRef<HTMLDivElement>(null);
  const [scriptReady, setScriptReady] = useState(false);
  const [clientId, setClientId] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Already signed in: skip this page. Also fetch the client ID.
  useEffect(() => {
    let cancelled = false;
    getMe()
      .then((user) => {
        if (!cancelled && user) router.replace(next);
      })
      .catch(() => {});
    getAuthConfig()
      .then((config) => {
        if (!cancelled) setClientId(config.googleClientId);
      })
      .catch(() => {
        if (!cancelled) setError("Can't reach the server. Is the backend running?");
      });
    return () => {
      cancelled = true;
    };
  }, [router, next]);

  const onCredential = useCallback(
    async ({ credential }: google.accounts.id.CredentialResponse) => {
      setBusy(true);
      setError(null);
      try {
        await signInWithGoogle(credential);
        router.replace(next);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "Sign-in failed. Please try again.");
        setBusy(false);
      }
    },
    [router, next],
  );

  useEffect(() => {
    if (!scriptReady || !clientId || !buttonRef.current) return;
    google.accounts.id.initialize({ client_id: clientId, callback: onCredential });
    google.accounts.id.renderButton(buttonRef.current, {
      theme: "outline",
      size: "large",
      shape: "pill",
      text: mode === "signup" ? "signup_with" : "signin_with",
      width: 280,
    });
  }, [scriptReady, clientId, mode, onCredential]);

  return (
    <div className="flex flex-col items-center gap-3">
      <Script
        src="https://accounts.google.com/gsi/client"
        onReady={() => setScriptReady(true)}
      />
      <div ref={buttonRef} className="min-h-11" aria-busy={busy} />
      {clientId === null && (
        <p className="text-sm text-red-600">Google sign-in isn&apos;t configured on the server.</p>
      )}
      {busy && <p className="text-sm text-zinc-500">Signing you in…</p>}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
