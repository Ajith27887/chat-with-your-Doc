"use client";

import type { DocumentItem } from "@/lib/api";

// Step 13e: search all documents (null) or only the picked ones.
export function DocumentScope({
  docs,
  scope,
  onChange,
  disabled,
}: {
  docs: DocumentItem[];
  scope: string[] | null;
  onChange: (scope: string[] | null) => void;
  disabled: boolean;
}) {
  const label =
    scope === null
      ? "All documents"
      : scope.length === 1
        ? (docs.find((d) => d.id === scope[0])?.title ?? "1 document")
        : `${scope.length} documents`;

  function toggle(id: string, on: boolean) {
    const next = new Set(scope ?? []);
    if (on) next.add(id);
    else next.delete(id);
    // Unpicking the last one goes back to all documents.
    onChange(next.size === 0 ? null : docs.filter((d) => next.has(d.id)).map((d) => d.id));
  }

  return (
    <details className="relative inline-block text-sm">
      <summary
        aria-disabled={disabled}
        className={`cursor-pointer list-none rounded-full border border-zinc-300 px-3 py-1 dark:border-zinc-700 ${disabled ? "pointer-events-none opacity-50" : "hover:bg-zinc-100 dark:hover:bg-zinc-900"}`}
      >
        Search in: <span className="font-medium">{label}</span> ▾
      </summary>
      <div className="absolute bottom-full left-0 z-10 mb-2 max-h-72 w-72 overflow-y-auto rounded-lg border border-zinc-200 bg-white p-2 shadow-lg dark:border-zinc-800 dark:bg-zinc-950">
        <label className="flex items-center gap-2 rounded px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-900">
          <input type="radio" checked={scope === null} onChange={() => onChange(null)} />
          All documents
        </label>
        <hr className="my-1 border-zinc-200 dark:border-zinc-800" />
        {docs.map((d) => (
          <label key={d.id} className="flex items-center gap-2 rounded px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-900">
            <input type="checkbox" checked={scope?.includes(d.id) ?? false} onChange={(e) => toggle(d.id, e.target.checked)} />
            <span className="truncate" title={d.title}>
              {d.title}
            </span>
          </label>
        ))}
      </div>
    </details>
  );
}
