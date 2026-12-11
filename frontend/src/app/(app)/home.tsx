"use client";

import { SignedIn } from "@/components/auth-guard";
import { DocumentsPage } from "@/components/documents/documents-page";

export function Home() {
  return <SignedIn>{() => <DocumentsPage />}</SignedIn>;
}
