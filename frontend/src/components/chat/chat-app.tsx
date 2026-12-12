"use client";

import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  createConversation,
  deleteConversation,
  getMessages,
  listConversations,
  listDocuments,
  type ChatMessage,
  type Citation,
  type Conversation,
  type DocumentItem,
} from "@/lib/api";
import { AskError, askQuestion, GENERIC_ERROR, type Stage } from "@/lib/chat-stream";
import { CitationPanel } from "./citation-panel";
import { ConversationList } from "./conversation-list";
import { DocumentScope } from "./document-scope";
import { MessageView } from "./message-view";

type Thread =
  | { convId: string; status: "loading" }
  | { convId: string; status: "not-found" }
  | { convId: string; status: "error" }
  | { convId: string; status: "loaded"; messages: ChatMessage[] };

// A question waiting for the server's final event. `from` is the URL's id when
// it was asked (null at /chat), so it stays visible while a new conversation's
// URL replaces /chat.
type InFlight = { convId: string | null; from: string | null; question: string; stage: Stage | null };

// `seq` changes on every click, so clicking a citation again re-reads its
// source (it may have been deleted or replaced since).
// `convId` scopes it to its conversation: switching conversations hides it.
type Opened = { convId: string | null; messageId: string; citation: Citation; number: number; seq: number };

// An error banner, shown only in the conversation it happened in.
type ErrorNote = { convId: string | null; message: string };

const STAGES: { stage: Stage; label: string }[] = [
  { stage: "searching", label: "Searching your documents" },
  { stage: "answering", label: "Writing the answer" },
  { stage: "checking", label: "Checking every citation" },
];

function Progress({ stage }: { stage: Stage | null }) {
  const at = stage ? STAGES.findIndex((s) => s.stage === stage) : -1;
  return (
    <ol aria-live="polite" aria-label="Progress" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
      {STAGES.map((s, i) => (
        <li
          key={s.stage}
          data-current={i === at || undefined}
          className={i === at ? "font-medium text-blue-700 dark:text-blue-300" : i < at ? "text-zinc-500 line-through" : "text-zinc-400"}
        >
          {i === at && <span className="mr-1 inline-block animate-pulse">●</span>}
          {s.label}
          {i === at && "…"}
        </li>
      ))}
    </ol>
  );
}

export function ChatApp() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useParams<{ id?: string }>();
  const id = params.id ?? null;

  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [docs, setDocs] = useState<DocumentItem[] | null>(null);
  const [docsError, setDocsError] = useState(false);
  const [thread, setThread] = useState<Thread | null>(null);
  const [inFlight, setInFlight] = useState<InFlight | null>(null);
  const [errorNote, setError] = useState<ErrorNote | null>(null);
  const [input, setInput] = useState("");
  const [scope, setScope] = useState<string[] | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  // A conversation this page just created: its (empty) thread is already set.
  const created = useRef<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const toLogin = useCallback(() => router.replace(`/login?next=${encodeURIComponent(pathname)}`), [router, pathname]);

  const refreshConversations = useCallback(async () => {
    try {
      setConversations(await listConversations());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) toLogin();
    }
  }, [toLogin]);

  // The sidebar and the ready documents, once.
  useEffect(() => {
    listConversations()
      .then(setConversations)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) toLogin();
        else setConversations([]);
      });
    listDocuments()
      .then(setDocs)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) toLogin();
        else setDocsError(true);
      });
  }, [toLogin]);

  // The open conversation's messages.
  useEffect(() => {
    if (!id) return;
    // Just created by send(): its empty thread is already set. Skip the fetch
    // once, for the URL change right after creation; later visits load it.
    if (created.current === id) {
      created.current = null;
      return;
    }
    let cancelled = false;
    getMessages(id)
      .then((messages) => {
        if (!cancelled) setThread({ convId: id, status: "loaded", messages });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) return toLogin();
        setThread({ convId: id, status: err instanceof ApiError && err.status === 404 ? "not-found" : "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [id, toLogin]);

  const current: Thread | null = id === null ? null : thread?.convId === id ? thread : { convId: id, status: "loading" };
  const messageCount = current?.status === "loaded" ? current.messages.length : 0;
  const pendingHere = inFlight !== null && (inFlight.convId === id || inFlight.from === id);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messageCount, pendingHere]);

  const readyDocs = docs?.filter((d) => d.active !== null) ?? [];
  // Picked documents that are no longer ready are dropped from the scope.
  const liveScope = scope?.filter((s) => readyDocs.some((d) => d.id === s)) ?? null;
  const effectiveScope = liveScope && liveScope.length > 0 ? liveScope : null;

  async function send() {
    const question = input.trim();
    if (!question || inFlight) return;
    setError(null);
    setOpened(null);
    let convId = id;
    setInFlight({ convId, from: id, question, stage: null });
    try {
      if (!convId) {
        // The first question at /chat creates the conversation. The layout
        // stays mounted across the URL change, so the stream keeps going.
        const conv = await createConversation();
        convId = conv.id;
        created.current = conv.id;
        setThread({ convId: conv.id, status: "loaded", messages: [] });
        setConversations((list) => [conv, ...(list ?? [])]);
        setInFlight({ convId: conv.id, from: id, question, stage: null });
        router.replace(`/chat/${conv.id}`);
      }
      const target = convId;
      const result = await askQuestion(target, question, effectiveScope ?? undefined, (stage) =>
        setInFlight((f) => (f ? { ...f, stage } : f)),
      );
      const userMessage: ChatMessage = {
        id: result.userMessageId,
        role: "user",
        content: question,
        status: null,
        model: null,
        createdAt: result.message.createdAt,
        searchedIn: result.searchedIn,
        citations: [],
      };
      setThread((t) =>
        t?.convId === target && t.status === "loaded" ? { ...t, messages: [...t.messages, userMessage, result.message] } : t,
      );
      setInput("");
      // The first question renames the conversation.
      void refreshConversations();
    } catch (err) {
      if (err instanceof AskError && err.status === 401) return toLogin();
      if (err instanceof ApiError && err.status === 401) return toLogin();
      setError({ convId: convId ?? id, message: err instanceof AskError ? err.message : GENERIC_ERROR });
    } finally {
      setInFlight(null);
    }
  }

  async function removeConversation(convId: string) {
    try {
      await deleteConversation(convId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toLogin();
      // Already gone (404) is fine; anything else is reported.
      if (!(err instanceof ApiError && err.status === 404)) {
        setError({ convId: id, message: "Couldn't delete the conversation, please try again" });
        return;
      }
    }
    setConversations((list) => list?.filter((c) => c.id !== convId) ?? null);
    if (convId === id) {
      setOpened(null);
      router.push("/chat");
    }
  }

  const openCitation = useCallback(
    (messageId: string, citation: Citation, number: number) => {
      setOpened((o) => ({ convId: id, messageId, citation, number, seq: (o?.seq ?? 0) + 1 }));
    },
    [id],
  );
  const closeCitation = useCallback(() => setOpened(null), []);

  const error = errorNote?.convId === id ? errorNote.message : null;
  const shownCitation = opened?.convId === id ? opened : null;

  const noReadyDocs = docs !== null && readyDocs.length === 0;
  const canSend = !inFlight && input.trim() !== "" && current?.status !== "not-found" && current?.status !== "error";

  let body: React.ReactNode;
  if (current?.status === "not-found") {
    body = (
      <div className="m-auto text-center">
        <p className="text-lg font-semibold">Conversation not found</p>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">It may have been deleted, or it belongs to another account.</p>
        <Link href="/chat" className="mt-3 inline-block text-sm underline">
          Start a new chat
        </Link>
      </div>
    );
  } else if (current?.status === "error") {
    body = <p className="m-auto text-sm text-red-600">Couldn&apos;t load this conversation. Please reload the page.</p>;
  } else if (current?.status === "loading") {
    body = <p className="m-auto text-sm text-zinc-500">Loading conversation…</p>;
  } else {
    const messages = current?.status === "loaded" ? current.messages : [];
    body = (
      <div className="mx-auto w-full max-w-3xl space-y-4 px-6 py-6">
        {messages.length === 0 && !pendingHere && (
          <div className="py-16 text-center text-zinc-500">
            <p className="text-lg font-medium text-zinc-700 dark:text-zinc-300">Ask a question about your documents</p>
            <p className="mt-1 text-sm">Every answer cites its source, and you can open each one to check it.</p>
          </div>
        )}
        {messages.map((m, i) => {
          const prev = messages[i - 1];
          return (
            <MessageView
              key={m.id}
              message={m}
              searchedIn={m.role === "assistant" && prev?.role === "user" ? prev.searchedIn : undefined}
              activeNumber={shownCitation?.messageId === m.id ? shownCitation.number : null}
              onOpen={openCitation}
            />
          );
        })}
        {pendingHere && inFlight && (
          <>
            <div className="flex justify-end">
              <p className="max-w-2xl whitespace-pre-wrap break-words rounded-2xl bg-zinc-900 px-4 py-2 text-white opacity-80 dark:bg-zinc-100 dark:text-zinc-900">
                {inFlight.question}
              </p>
            </div>
            <Progress stage={inFlight.stage} />
          </>
        )}
        <div ref={bottom} />
      </div>
    );
  }

  return (
    <div className="flex h-[calc(100dvh-53px)] min-h-0">
      <ConversationList conversations={conversations} activeId={id} busyId={inFlight?.convId ?? null} onDelete={removeConversation} />

      <section className="flex min-w-0 flex-1 flex-col">
        {noReadyDocs ? (
          <div className="m-auto max-w-md text-center">
            <p className="text-lg font-semibold">No documents ready yet</p>
            <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
              Upload a PDF, DOCX or TXT file and wait for it to finish processing. Then you can ask questions about it here.
            </p>
            <Link
              href="/"
              className="mt-4 inline-block rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
            >
              Go to your documents
            </Link>
          </div>
        ) : (
          <>
            <div className="flex flex-1 overflow-y-auto">{body}</div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
              className="border-t border-zinc-200 px-6 py-3 dark:border-zinc-800"
            >
              <div className="mx-auto max-w-3xl">
                {error && (
                  <div role="alert" className="mb-2 flex items-start justify-between gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
                    <span>{error}</span>
                    <button type="button" onClick={() => setError(null)} aria-label="Dismiss" className="opacity-60 hover:opacity-100">
                      ✕
                    </button>
                  </div>
                )}
                {docsError && <p className="mb-2 text-sm text-red-600">Couldn&apos;t load your documents list.</p>}
                <div className="flex items-end gap-2">
                  <textarea
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (canSend) void send();
                      }
                    }}
                    rows={2}
                    maxLength={2000}
                    placeholder="Ask a question about your documents…"
                    aria-label="Question"
                    className="min-h-[2.75rem] flex-1 resize-none rounded-lg border border-zinc-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-zinc-500 dark:border-zinc-700"
                  />
                  <button
                    type="submit"
                    disabled={!canSend}
                    className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    {inFlight ? "Working…" : "Send"}
                  </button>
                </div>
                {docs !== null && readyDocs.length > 0 && (
                  <div className="mt-2">
                    <DocumentScope docs={readyDocs} scope={effectiveScope} onChange={setScope} disabled={inFlight !== null} />
                  </div>
                )}
              </div>
            </form>
          </>
        )}
      </section>

      {shownCitation && (
        <CitationPanel key={shownCitation.seq} citation={shownCitation.citation} number={shownCitation.number} onClose={closeCitation} />
      )}
    </div>
  );
}
