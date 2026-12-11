"use client";

import { SignedIn } from "@/components/auth-guard";

export function Home() {
  return (
    <SignedIn>
      {(user) => (
        <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-16">
          <h1 className="text-2xl font-semibold tracking-tight">You&apos;re signed in</h1>
          <p className="mt-2 text-zinc-600 dark:text-zinc-400">
            Signed in as {user.email}. Uploading and chatting with documents come in the next steps.
          </p>
        </main>
      )}
    </SignedIn>
  );
}
