import Link from "next/link";
import { Suspense } from "react";
import { GoogleSignIn } from "./google-sign-in";

type Copy = {
  title: string;
  subtitle: string;
  switchText?: string;
  switchLink?: { href: string; label: string };
};

const copy: Record<"signin" | "signup", Copy> = {
  signin: {
    title: "Log in",
    subtitle: "Welcome back. Sign in to chat with your documents.",
    switchText: "New here?",
    switchLink: { href: "/signup", label: "Create an account" },
  },
  signup: {
    title: "Create your account",
    subtitle: "Upload documents and ask questions about them.",
  },
};

export function AuthCard({ mode }: { mode: "signin" | "signup" }) {
  const c = copy[mode];
  return (
    <main className="flex flex-1 items-center justify-center bg-zinc-50 px-4 dark:bg-black">
      <div className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-8 text-center shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
        <p className="mb-6 text-sm font-medium text-zinc-500">Chat with your docs</p>
        <h1 className="text-2xl font-semibold tracking-tight">{c.title}</h1>
        <p className="mt-2 mb-8 text-sm text-zinc-600 dark:text-zinc-400">{c.subtitle}</p>
        {/* useSearchParams (for ?next=) needs a Suspense boundary. */}
        <Suspense fallback={<div className="min-h-11" />}>
          <GoogleSignIn mode={mode} />
        </Suspense>
        {c.switchLink && (
          <p className="mt-8 text-sm text-zinc-600 dark:text-zinc-400">
            {c.switchText}{" "}
            <Link href={c.switchLink.href} className="font-medium text-foreground underline underline-offset-4">
              {c.switchLink.label}
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}
	