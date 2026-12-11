import type { Metadata } from "next";
import { AuthCard } from "@/components/auth-card";

export const metadata: Metadata = { title: "Sign up · Chat with your docs" };

export default function SignupPage() {
  return <AuthCard mode="signup" />;
}
