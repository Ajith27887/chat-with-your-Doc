import type { Metadata } from "next";
import { AuthCard } from "@/components/auth-card";

export const metadata: Metadata = { title: "Log in · Chat with your docs" };

export default function LoginPage() {
  return <AuthCard mode="signin" />;
}
