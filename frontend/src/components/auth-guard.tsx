"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, use, useEffect, useState, type ReactNode } from "react";
import { getMe, logout, type User } from "@/lib/api";

type Session = { status: "loading" } | { status: "error" } | { status: "signed-in"; user: User };

const SessionContext = createContext<Session>({ status: "loading" });

// Checks the session once for every page in the group: a logged-out user is
// sent to /login and brought back here afterwards. It always renders
// {children} (Next validates each segment for instant navigation), so pages
// wait for the user themselves, with <SignedIn>.
export function AuthGuard({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [session, setSession] = useState<Session>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    getMe()
      .then((user) => {
        if (cancelled) return;
        if (user) setSession({ status: "signed-in", user });
        else router.replace(`/login?next=${encodeURIComponent(pathname)}`);
      })
      .catch(() => {
        if (!cancelled) setSession({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [router, pathname]);

  async function onLogout() {
    await logout();
    router.replace("/login");
  }

  return (
    <SessionContext value={session}>
      <header className="flex items-center justify-between border-b border-zinc-200 px-6 py-3 dark:border-zinc-800">
        <div className="flex items-center gap-6">
          <span className="font-semibold">Chat with your docs</span>
          {session.status === "signed-in" && (
            <nav className="flex gap-4 text-sm">
              <Link href="/" className={pathname === "/" ? "font-medium" : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"}>
                Documents
              </Link>
              <Link
                href="/chat"
                className={pathname.startsWith("/chat") ? "font-medium" : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"}
              >
                Chat
              </Link>
            </nav>
          )}
        </div>
        {session.status === "signed-in" && (
          <div className="flex items-center gap-4 text-sm">
            <span className="text-zinc-600 dark:text-zinc-400">{session.user.email}</span>
            <button
              type="button"
              onClick={onLogout}
              className="rounded-full border border-zinc-300 px-3 py-1 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
            >
              Log out
            </button>
          </div>
        )}
      </header>
      {children}
    </SessionContext>
  );
}

// Renders children(user) once the user is known; a placeholder until then.
export function SignedIn({ children }: { children: (user: User) => ReactNode }) {
  const session = use(SessionContext);
  if (session.status === "error") {
    return (
      <p className="m-auto text-sm text-red-600">Can&apos;t reach the server. Is the backend running?</p>
    );
  }
  if (session.status === "loading") return <p className="m-auto text-sm text-zinc-500">Loading…</p>;
  return children(session.user);
}
