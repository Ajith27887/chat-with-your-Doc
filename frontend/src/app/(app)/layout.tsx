import { Suspense } from "react";
import { AuthGuard } from "@/components/auth-guard";

// Every page in this group needs a signed-in user. AuthGuard reads the URL
// (usePathname), which is runtime data on dynamic routes like /chat/[id], so
// with Cache Components it needs a Suspense boundary.
export default function AppLayout({ children }: LayoutProps<"/">) {
  return (
    <Suspense
      fallback={
        <header className="border-b border-zinc-200 px-6 py-3 dark:border-zinc-800">
          <span className="font-semibold">Chat with your docs</span>
        </header>
      }
    >
      <AuthGuard>{children}</AuthGuard>
    </Suspense>
  );
}
