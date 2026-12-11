"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, deleteDocument, listDocuments, uploadDocument, uploadVersion, type DocumentItem } from "@/lib/api";
import { deleteNotice, uploadErrorNotice, uploadNotice, type Notice } from "@/lib/upload-messages";
import { DocumentRow } from "./document-row";
import { FilePicker } from "./file-picker";

const POLL_MS = 3000;

type Load = { status: "loading" } | { status: "error" } | { status: "loaded"; docs: DocumentItem[] };

export function DocumentsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [notice, setNotice] = useState<Notice | null>(null);
  // One upload at a time: a second click can't start a second request (which
  // for a new document would create a duplicate document).
  const [uploading, setUploading] = useState(false);
  // The document being deleted. Uploads and other deletes wait for it.
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const busy = uploading || deletingId !== null;
  // Ignore responses from a list request older than the newest one.
  const requestSeq = useRef(0);

  const toLogin = useCallback(
    () => router.replace(`/login?next=${encodeURIComponent(pathname)}`),
    [router, pathname],
  );

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      const docs = await listDocuments();
      if (seq === requestSeq.current) setLoad({ status: "loaded", docs });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toLogin();
      // Keep showing the last list if a poll fails; only a first load errors.
      if (seq === requestSeq.current) setLoad((l) => (l.status === "loaded" ? l : { status: "error" }));
    }
  }, [toLogin]);

  // First load.
  useEffect(() => {
    const seq = ++requestSeq.current;
    listDocuments()
      .then((docs) => {
        if (seq === requestSeq.current) setLoad({ status: "loaded", docs });
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) return toLogin();
        if (seq === requestSeq.current) setLoad({ status: "error" });
      });
  }, [toLogin]);

  // Poll while any document's newest version is processing; stop otherwise.
  const anyProcessing = load.status === "loaded" && load.docs.some((d) => d.latest.status === "processing");
  useEffect(() => {
    if (!anyProcessing) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyProcessing, refresh]);

  async function upload(file: File, documentId?: string) {
    setUploading(true);
    setNotice(null);
    try {
      const result = documentId ? await uploadVersion(documentId, file) : await uploadDocument(file);
      setNotice(uploadNotice(file.name, result));
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toLogin();
      setNotice(uploadErrorNotice(file.name, err));
    } finally {
      setUploading(false);
    }
  }

  async function remove(doc: DocumentItem) {
    setDeletingId(doc.id);
    setNotice(null);
    try {
      await deleteDocument(doc.id);
      setNotice(deleteNotice(doc.title));
      // Drop it at once; the refresh below confirms.
      setLoad((l) => (l.status === "loaded" ? { ...l, docs: l.docs.filter((d) => d.id !== doc.id) } : l));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return toLogin();
      setNotice(deleteNotice(doc.title, err));
    } finally {
      setDeletingId(null);
    }
    await refresh();
  }

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-10">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Your documents</h1>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">PDF, DOCX or TXT, up to 25 MB.</p>
        </div>
        <FilePicker
          label={uploading ? "Uploading…" : "Upload document"}
          disabled={busy}
          onFile={(file) => void upload(file)}
          primary
        />
      </div>

      {notice && (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={`mt-6 flex items-start justify-between gap-4 rounded-lg border px-4 py-3 text-sm ${
            notice.tone === "error"
              ? "border-red-300 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
              : notice.tone === "success"
                ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
                : "border-zinc-300 bg-zinc-50 text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="opacity-60 hover:opacity-100">
            ×
          </button>
        </div>
      )}

      <section className="mt-8">
        {load.status === "loading" && <p className="text-sm text-zinc-500">Loading documents…</p>}
        {load.status === "error" && (
          <p className="text-sm text-red-600">
            Couldn&apos;t load your documents.{" "}
            <button type="button" className="underline" onClick={() => void refresh()}>
              Try again
            </button>
          </p>
        )}
        {load.status === "loaded" && load.docs.length === 0 && (
          <div className="rounded-lg border border-dashed border-zinc-300 px-6 py-12 text-center text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">
            No documents yet. Upload one to start chatting with it.
          </div>
        )}
        {load.status === "loaded" && load.docs.length > 0 && (
          <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {load.docs.map((doc) => (
              <DocumentRow
                key={doc.id}
                doc={doc}
                busy={busy}
                deleting={deletingId === doc.id}
                onUploadVersion={(file) => void upload(file, doc.id)}
                onDelete={() => void remove(doc)}
              />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
