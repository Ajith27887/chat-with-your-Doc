"use client";

import { useEffect, useState } from "react";
import { ApiError, getCitation, type Citation, type CitationSource } from "@/lib/api";
import { ChunkText, quoteVisible } from "./chunk-text";

export function pages(start: number | null, end: number | null): string | null {
  if (start === null) return null;
  return end !== null && end !== start ? `pages ${start}–${end}` : `page ${start}`;
}

type Load =
  | { status: "loading" }
  | { status: "deleted" }
  | { status: "error" }
  | { status: "loaded"; source: CitationSource };

// The side panel for one citation: where it's from, and the chunk text with
// the quote highlighted, so every claim can be checked in one click.
export function CitationPanel({ citation, number, onClose }: { citation: Citation; number: number; onClose: () => void }) {
  const [load, setLoad] = useState<{ chunkId: string; load: Load } | null>(null);
  const current: Load = load?.chunkId === citation.chunkId ? load.load : { status: "loading" };

  useEffect(() => {
    let cancelled = false;
    getCitation(citation.chunkId)
      .then((source) => {
        if (!cancelled) setLoad({ chunkId: citation.chunkId, load: { status: "loaded", source } });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const status: Load = err instanceof ApiError && err.status === 404 ? { status: "deleted" } : { status: "error" };
        setLoad({ chunkId: citation.chunkId, load: status });
      });
    return () => {
      cancelled = true;
    };
  }, [citation.chunkId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const where = pages(citation.pageStart, citation.pageEnd);

  return (
    <aside
      aria-label={`Source ${number}`}
      className="flex w-full shrink-0 flex-col border-l border-zinc-200 bg-white lg:w-[28rem] dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Source [{number}]</p>
          <h2 className="truncate font-semibold" title={citation.documentTitle}>
            {citation.documentTitle}
          </h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            v{citation.versionNumber}
            {where && ` · ${where}`}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close source" className="rounded-full px-2 py-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-900">
          ✕
        </button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {current.status === "loading" && <p className="text-sm text-zinc-500">Loading source…</p>}
        {current.status === "error" && <p className="text-sm text-red-600">Couldn&apos;t load the source. Please try again.</p>}
        {current.status === "deleted" && (
          <p className="rounded-md border border-zinc-300 bg-zinc-50 px-3 py-2 text-sm text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
            Source deleted. The document this answer cited has been removed.
          </p>
        )}
        {current.status === "loaded" && <SourceBody source={current.source} quote={citation.quote} />}
      </div>
    </aside>
  );
}

function SourceBody({ source, quote }: { source: CitationSource; quote: string }) {
  const important = source.warnings.filter((w) => w.important);
  return (
    <>
      {!source.isActive && (
        <p className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-200">
          From v{source.versionNumber} — a newer version has been uploaded
          {source.activeVersionNumber !== null && ` (v${source.activeVersionNumber} is current)`}.
        </p>
      )}
      {important.length > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <p className="font-medium">Check this document before relying on it:</p>
          <ul className="mt-1 list-disc pl-5">
            {important.map((w, i) => (
              <li key={i}>{w.text}</li>
            ))}
          </ul>
        </div>
      )}
      {source.sectionTitle && <p className="text-xs font-medium text-zinc-500">{source.sectionTitle}</p>}
      {!quoteVisible(source.content, quote) && (
        <blockquote className="border-l-4 border-yellow-400 pl-3 text-sm italic text-zinc-700 dark:text-zinc-300">“{quote}”</blockquote>
      )}
      <ChunkText content={source.content} quote={quote} />
    </>
  );
}
