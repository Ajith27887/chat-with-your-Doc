import { fileTypeFromBuffer } from "file-type";

export type FileKind =
  | { ext: "pdf"; mime: "application/pdf" }
  | { ext: "docx"; mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }
  | { ext: "txt"; mime: "text/plain" };

// The real type of an upload, from its bytes. The file name's extension and
// the browser's Content-Type are never consulted: both are up to the client.
// Returns null for anything that isn't a PDF, a DOCX or plain UTF-8 text.
// A text file that file-type recognises as something else (it starts with
// "<?xml", or it's RTF) is rejected on purpose: only plain text counts as TXT.
export async function detectKind(buf: Uint8Array): Promise<FileKind | null> {
  const detected = await fileTypeFromBuffer(buf);
  if (detected) {
    if (detected.ext === "pdf") return { ext: "pdf", mime: "application/pdf" };
    if (detected.ext === "docx") {
      return {
        ext: "docx",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
    }
    return null;
  }
  if (buf.includes(0)) return null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
  return { ext: "txt", mime: "text/plain" };
}
