"use client";

import Link from "next/link";
import { useState } from "react";
import type { Conversation } from "@/lib/api";

// The user's conversations (GET /conversations lists only their own), with
// "New chat" and delete behind an inline confirm.
export function ConversationList({
  conversations,
  activeId,
  busyId,
  onDelete,
}: {
  conversations: Conversation[] | null;
  activeId: string | null;
  // A conversation with a question in flight can't be deleted.
  busyId: string | null;
  onDelete: (id: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  return (
    <nav aria-label="Conversations" className="flex w-64 shrink-0 flex-col border-r border-zinc-200 dark:border-zinc-800">
      <div className="p-3">
        <Link
          href="/chat"
          className="block rounded-full bg-zinc-900 px-4 py-2 text-center text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          New chat
        </Link>
      </div>
      <ul className="flex-1 overflow-y-auto px-2 pb-3 text-sm">
        {conversations === null && <li className="px-2 py-1 text-zinc-500">Loading…</li>}
        {conversations?.length === 0 && <li className="px-2 py-1 text-zinc-500">No conversations yet.</li>}
        {conversations?.map((c) => (
          <li key={c.id} className="group">
            {confirming === c.id ? (
              <div role="alertdialog" aria-label={`Delete ${c.title}`} className="my-1 rounded-md border border-red-200 bg-red-50 px-2 py-2 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
                <p className="truncate">Delete “{c.title}”?</p>
                <div className="mt-1 flex justify-end gap-2">
                  <button type="button" onClick={() => setConfirming(null)} className="rounded-full px-2 py-0.5 hover:bg-red-100 dark:hover:bg-red-900">
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      setConfirming(null);
                      setDeleting(c.id);
                      try {
                        await onDelete(c.id);
                      } finally {
                        setDeleting(null);
                      }
                    }}
                    className="rounded-full bg-red-600 px-2 py-0.5 text-white hover:bg-red-700"
                  >
                    Delete
                  </button>
                </div>
              </div>
            ) : (
              <div
                className={`flex items-center rounded-md ${
                  c.id === activeId ? "bg-zinc-200 dark:bg-zinc-800" : "hover:bg-zinc-100 dark:hover:bg-zinc-900"
                }`}
              >
                <Link href={`/chat/${c.id}`} className="min-w-0 flex-1 truncate px-2 py-1.5" title={c.title} aria-current={c.id === activeId ? "page" : undefined}>
                  {deleting === c.id ? "Deleting…" : c.title}
                </Link>
                <button
                  type="button"
                  disabled={busyId === c.id || deleting !== null}
                  onClick={() => setConfirming(c.id)}
                  aria-label={`Delete conversation ${c.title}`}
                  className="px-2 text-zinc-400 opacity-0 group-hover:opacity-100 hover:text-red-600 focus:opacity-100 disabled:hidden"
                >
                  ✕
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
