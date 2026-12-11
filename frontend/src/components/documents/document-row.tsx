"use client";

import { useState } from "react";
import type { DocumentItem, VersionStatus } from "@/lib/api";
import { DocumentDetails, ImportantWarnings } from "./document-details";
import { FilePicker } from "./file-picker";

const BADGE: Record<VersionStatus, { label: string; className: string }> = {
  processing: {
    label: "Processing",
    className: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  },
  ready: {
    label: "Ready",
    className: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  },
  failed: { label: "Failed", className: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200" },
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function DocumentRow({
  doc,
  busy,
  deleting,
  onUploadVersion,
  onDelete,
}: {
  doc: DocumentItem;
  // An upload or a delete is running somewhere on the page.
  busy: boolean;
  // This document is being deleted.
  deleting: boolean;
  onUploadVersion: (file: File) => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const { active, latest } = doc;
  const badge = BADGE[latest.status];
  // The newest upload isn't the one answering (it's processing or failed).
  const pending = !active || active.versionId !== latest.versionId;
  const important = [
    ...(active?.warnings.filter((w) => w.important) ?? []),
    ...(pending ? latest.warnings.filter((w) => w.important) : []),
  ];

  return (
    <li className="px-4 py-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium" title={doc.title}>
              {doc.title}
            </span>
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}>
              {latest.status === "processing" && (
                <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current align-middle" />
              )}
              {badge.label}
              {pending && latest.versionNumber > 1 ? ` · v${latest.versionNumber}` : ""}
            </span>
          </div>
          <p className="mt-1 text-xs text-zinc-500">
            {active ? `Active version: v${active.versionNumber}` : "No ready version yet"} · Updated{" "}
            {dateFormat.format(new Date(doc.updatedAt))}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="rounded-full px-3 py-1 text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900"
          >
            {open ? "Hide details" : "Details"}
          </button>
          <FilePicker label="Upload new version" disabled={busy} onFile={onUploadVersion} />
          {!confirming && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(true)}
              className="rounded-full px-3 py-1 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950"
            >
              {deleting ? "Deleting…" : "Delete"}
            </button>
          )}
        </div>
      </div>

      {confirming && (
        <div
          role="alertdialog"
          aria-label={`Delete ${doc.title}`}
          className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
        >
          <span>
            Delete “{doc.title}” and all its versions permanently? Answers that cited it will show “Source deleted”.
          </span>
          <span className="flex gap-2">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded-full px-3 py-1 hover:bg-red-100 dark:hover:bg-red-900"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                onDelete();
              }}
              className="rounded-full bg-red-600 px-3 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-50"
            >
              Delete permanently
            </button>
          </span>
        </div>
      )}

      {latest.status === "processing" && active && (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          v{latest.versionNumber} is processing. v{active.versionNumber} still answers questions until it&apos;s ready.
        </p>
      )}
      {latest.status === "processing" && !active && (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          Reading and indexing the document. This page updates when it&apos;s ready.
        </p>
      )}
      {latest.status === "failed" && (
        <div className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <p>
            v{latest.versionNumber} failed: {latest.error ?? "unknown error"}
          </p>
          <p className="mt-1 text-red-700 dark:text-red-300">
            {active
              ? `v${active.versionNumber} is still the version that answers questions.`
              : "No version of this document is ready yet. Upload the file again or a different one."}
          </p>
        </div>
      )}

      {important.length > 0 && <ImportantWarnings warnings={important} />}
      {open && <DocumentDetails doc={doc} />}
    </li>
  );
}
