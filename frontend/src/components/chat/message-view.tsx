import Link from "next/link";
import type { ChatMessage, Citation, SearchedIn } from "@/lib/api";
import { pages } from "./citation-panel";

// The text the backend writes over an answer whose cited document was deleted
// (SOURCE_DELETED in backend/src/documents/routes.ts).
const SOURCE_DELETED = "Source deleted";

export type OpenCitation = (messageId: string, citation: Citation, number: number) => void;

// Answer text as React text nodes, never HTML: the quotes come from documents
// other people wrote. "[1]", "[2]" become buttons that open the source.
function AnswerText({ message, active, onOpen }: { message: ChatMessage; active: number | null; onOpen: OpenCitation }) {
  const parts = message.content.split(/(\[\d+\])/);
  return (
    <p className="whitespace-pre-wrap break-words leading-relaxed">
      {parts.map((part, i) => {
        const m = /^\[(\d+)\]$/.exec(part);
        const n = m ? Number(m[1]) : 0;
        const citation = m ? message.citations[n - 1] : undefined;
        if (!citation) return part;
        return (
          <button
            key={i}
            type="button"
            onClick={() => onOpen(message.id, citation, n)}
            aria-label={`Open source ${n}: ${citation.documentTitle}`}
            className={`mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded px-1 align-baseline text-xs font-semibold ${
              active === n
                ? "bg-blue-600 text-white"
                : "bg-blue-100 text-blue-800 hover:bg-blue-200 dark:bg-blue-950 dark:text-blue-200 dark:hover:bg-blue-900"
            }`}
          >
            {n}
          </button>
        );
      })}
    </p>
  );
}

function ScopeNote({ searchedIn }: { searchedIn: SearchedIn | undefined }) {
  if (searchedIn === undefined) return null;
  const text =
    searchedIn === null
      ? "All documents"
      : searchedIn.length === 0
        ? "documents that have since been deleted"
        : searchedIn.map((d) => d.title).join(", ");
  return <p className="mt-2 text-xs text-zinc-500">Searched in: {text}</p>;
}

function Refusal({ searchedIn }: { searchedIn: SearchedIn | undefined }) {
  return (
    <div
      data-refusal
      className="max-w-2xl rounded-lg border border-zinc-300 border-dashed bg-zinc-50 px-4 py-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
    >
      <p className="font-semibold">Not found in your documents</p>
      <p className="mt-1 text-zinc-600 dark:text-zinc-400">
        None of your documents supports an answer to this, so nothing was made up. You could:
      </p>
      <ul className="mt-1 list-disc pl-5 text-zinc-600 dark:text-zinc-400">
        <li>rephrase the question, using words the document itself uses;</li>
        <li>
          check on the{" "}
          <Link href="/" className="underline">
            Documents page
          </Link>{" "}
          that the document is ready;
        </li>
        <li>ask follow-ups as full questions (“What was North’s Q4 revenue?”, not “And Q4?”).</li>
      </ul>
      <ScopeNote searchedIn={searchedIn} />
    </div>
  );
}

export function MessageView({
  message,
  searchedIn,
  activeNumber,
  onOpen,
}: {
  message: ChatMessage;
  // The scope of the question this message answers.
  searchedIn?: SearchedIn;
  activeNumber: number | null;
  onOpen: OpenCitation;
}) {
  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <p className="max-w-2xl whitespace-pre-wrap break-words rounded-2xl bg-zinc-900 px-4 py-2 text-white dark:bg-zinc-100 dark:text-zinc-900">
          {message.content}
        </p>
      </div>
    );
  }
  if (message.status === "not_found") return <Refusal searchedIn={searchedIn} />;
  if (message.content === SOURCE_DELETED && message.citations.length === 0) {
    return (
      <p className="max-w-2xl rounded-lg border border-zinc-200 px-4 py-3 text-sm italic text-zinc-500 dark:border-zinc-800">
        Source deleted. This answer cited a document that has since been removed.
      </p>
    );
  }
  return (
    <div className="max-w-2xl rounded-lg border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950">
      <AnswerText message={message} active={activeNumber} onOpen={onOpen} />
      {message.citations.length > 0 && (
        <ol className="mt-3 flex flex-wrap gap-2">
          {message.citations.map((c, i) => {
            const where = pages(c.pageStart, c.pageEnd);
            return (
              <li key={c.chunkId}>
                <button
                  type="button"
                  onClick={() => onOpen(message.id, c, i + 1)}
                  className={`rounded-full border px-3 py-1 text-xs ${
                    activeNumber === i + 1
                      ? "border-blue-600 bg-blue-50 text-blue-900 dark:bg-blue-950 dark:text-blue-100"
                      : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
                  }`}
                >
                  [{i + 1}] {c.documentTitle} · v{c.versionNumber}
                  {where && ` · ${where}`}
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <ScopeNote searchedIn={searchedIn} />
    </div>
  );
}
