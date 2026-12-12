"use client";

import { SignedIn } from "@/components/auth-guard";
import { ChatApp } from "@/components/chat/chat-app";

export function ChatRoot() {
  return <SignedIn>{() => <ChatApp />}</SignedIn>;
}
