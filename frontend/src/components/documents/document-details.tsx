import type { DocumentItem, DocumentWarning } from "@/lib/api";

// Warnings the user must see before relying on the document's answers:
// instruction-like text (the document was written by someone else) and pages
// with no readable text. Always shown, not only in the details.
export function ImportantWarnings({ warnings }: { warnings: DocumentWarning[] }) {
  return (
    <div
      role="note"
      className="mt-3 rounded-md border-l-4 border-amber-500 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100"
    >
      <p className="font-semibold">Check before chatting</p>
      <p className="mt-0.5 text-amber-800 dark:text-amber-200">
        This document was written by someone else. Its text is only used as source material, never as
        instructions, but answers may be incomplete or affected.
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        {warnings.map((w, i) => (
          <li key={i}>{w.text}</li>
        ))}
      </ul>
    </div>
  );
}

function OtherWarnings({ title, warnings }: { title: string; warnings: DocumentWarning[] }) {
  const other = warnings.filter((w) => !w.important);
  if (other.length === 0) return null;
  return (
    <div className="mt-3">
      <h4 className="text-xs font-medium uppercase tracking-wide text-zinc-500">{title}</h4>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-zinc-600 dark:text-zinc-400">
        {other.map((w, i) => (
          <li key={i}>{w.text}</li>
        ))}
      </ul>
    </div>
  );
}

export function DocumentDetails({ doc }: { doc: DocumentItem }) {
  const { active, latest } = doc;
  const pendingDiffers = !active || active.versionId !== latest.versionId;
  return (
    <div className="mt-3 rounded-md bg-zinc-50 px-4 py-3 text-sm dark:bg-zinc-900">
      {active ? (
        <>
          <h3 className="text-xs font-medium uppercase tracking-wide text-zinc-500">
            Summary of v{active.versionNumber}
          </h3>
          <p className="mt-1 whitespace-pre-line">{active.summary ?? "No summary available."}</p>
          <p className="mt-2 text-xs text-zinc-500">
            {[
              active.pageCount != null ? `${active.pageCount} page${active.pageCount === 1 ? "" : "s"}` : null,
              active.parseMethod === "llm" ? "Read by AI (tables kept)" : active.parseMethod === "text" ? "Read from the file's text" : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <OtherWarnings title={`Notes on v${active.versionNumber}`} warnings={active.warnings} />
        </>
      ) : (
        <p className="text-zinc-600 dark:text-zinc-400">The summary appears once a version is ready.</p>
      )}
      {pendingDiffers && <OtherWarnings title={`Notes on v${latest.versionNumber}`} warnings={latest.warnings} />}
    </div>
  );
}
