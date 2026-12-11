import { AuthGuard } from "@/components/auth-guard";

// Every page in this group needs a signed-in user.
export default function AppLayout({ children }: LayoutProps<"/">) {
  return <AuthGuard>{children}</AuthGuard>;
}
