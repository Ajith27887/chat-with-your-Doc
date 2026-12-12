import { Suspense } from "react";
import { ChatRoot } from "./chat-root";

// The chat UI lives in the layout, so it stays mounted when the URL moves
// between /chat and /chat/[id] (a question asked at /chat keeps streaming
// after its new conversation's URL replaces it). The pages render nothing.
// The conversation id is read with useParams, which needs a Suspense boundary
// with Cache Components.
export default function ChatLayout({ children }: LayoutProps<"/chat">) {
  return (
    <>
      <Suspense fallback={<p className="m-auto text-sm text-zinc-500">Loading…</p>}>
        <ChatRoot />
      </Suspense>
      {children}
    </>
  );
}
