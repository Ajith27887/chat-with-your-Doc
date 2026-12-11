import mammoth from "mammoth";
import { extractText } from "unpdf";
import { htmlToMarkdown } from "./html-to-markdown.js";
import { ModelUnavailableError, type ParseResult, type PdfLlmParser } from "./types.js";

export const PDF_BATCH_PAGES = 20;
// The base64 PDF is sent inline in one request. Larger files use the text
// layer; if Gemini rejects a request as too large, the text layer is used too.
const MAX_LLM_BASE64_BYTES = 30 * 1024 * 1024;

export const MIME = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
} as const;

// Parses a stored file by its type. The type is the version's mime_type,
// which the upload route set from the file's first bytes (Step 7a), never
// from the client's file name or Content-Type.
export async function parseFile(
  mimeType: string,
  buf: Buffer,
  { pdfLlmParser }: { pdfLlmParser: PdfLlmParser | null },
): Promise<ParseResult> {
  if (mimeType === MIME.pdf) return parsePdf(buf, pdfLlmParser);
  if (mimeType === MIME.docx) return parseDocx(buf);
  if (mimeType === MIME.txt) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/\r\n?/g, "\n");
    return { pages: [{ page: null, markdown: text.trim() }], pageCount: null, parseMethod: "text", parseModel: null, warnings: [] };
  }
  throw new Error(`Unsupported file type: ${mimeType}`);
}

async function parseDocx(buf: Buffer): Promise<ParseResult> {
  const { value: html, messages } = await mammoth.convertToHtml({ buffer: buf });
  const warnings = messages
    .filter((m) => m.type === "warning")
    .slice(0, 5)
    .map((m) => `DOCX: ${m.message}`);
  return { pages: [{ page: null, markdown: htmlToMarkdown(html) }], pageCount: null, parseMethod: "text", parseModel: "mammoth", warnings };
}

// Ranges of consecutive page numbers, for warnings: [1,2,3,7] → "1–3, 7".
function ranges(pages: number[]) {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j]! + 1) j++;
    out.push(i === j ? `${pages[i]}` : `${pages[i]}–${pages[j]}`);
    i = j;
  }
  return out.join(", ");
}

async function parsePdf(buf: Buffer, llm: PdfLlmParser | null): Promise<ParseResult> {
  // Encode for the model before pdf.js sees the bytes, and give pdf.js its own
  // copy: it can detach the buffer it's handed.
  const base64 = buf.toString("base64");
  const { totalPages, text: textLayer } = await extractText(new Uint8Array(buf));
  const warnings: string[] = [];

  const fromLlm = new Map<number, string>();
  let llmUsed = false;
  const models = new Set<string>();
  // Batches served by a different model than requested (refusal fallback).
  const switched: { from: number; to: number; requested: string; served: string }[] = [];
  if (!llm) {
    warnings.push("Parsed from the PDF's text layer: no model is configured, so tables may have lost their layout.");
  } else if (base64.length > MAX_LLM_BASE64_BYTES) {
    warnings.push("Parsed from the PDF's text layer: the file is too large to send to the model, so tables may have lost their layout.");
  } else {
    for (let from = 1; from <= totalPages; from += PDF_BATCH_PAGES) {
      const to = Math.min(totalPages, from + PDF_BATCH_PAGES - 1);
      try {
        const result = await llm(base64, { from, to, totalPages });
        for (const [page, md] of result.pages) if (page >= 1 && page <= totalPages) fromLlm.set(page, md);
        if (result.pages.size > 0) {
          models.add(result.model);
          if (result.model !== result.requestedModel) {
            switched.push({ from, to, requested: result.requestedModel, served: result.model });
          }
        }
        llmUsed = true;
      } catch (err) {
        console.error(`PDF pages ${from}–${to}: model transcription failed: ${err instanceof Error ? err.message : err}`);
        // Later batches would fail the same way; use the text layer for them.
        if (err instanceof ModelUnavailableError) break;
      }
    }
  }

  const pages = [];
  const fellBack: number[] = [];
  for (let page = 1; page <= totalPages; page++) {
    const llmText = fromLlm.get(page);
    const layer = (textLayer[page - 1] ?? "").trim();
    // The model's text, unless it came back empty while the text layer has
    // something (then the text layer is used, and named in the warning).
    if (llmText !== undefined && (llmText.trim() !== "" || layer === "")) {
      pages.push({ page, markdown: llmText.trim() });
      continue;
    }
    if (llm && base64.length <= MAX_LLM_BASE64_BYTES) fellBack.push(page);
    pages.push({ page, markdown: layer });
  }
  for (const s of switched) {
    warnings.push(`Pages ${s.from}–${s.to} were transcribed by ${s.served} after ${s.requested} declined.`);
  }
  if (llmUsed && fellBack.length) {
    warnings.push(`Pages ${ranges(fellBack)} were read from the text layer because the model didn't return them; their tables may have lost their layout.`);
  } else if (llm && !llmUsed && base64.length <= MAX_LLM_BASE64_BYTES) {
    warnings.push("Parsed from the PDF's text layer because the model was unavailable; tables may have lost their layout.");
  }
  const empty = pages.filter((p) => !p.markdown).map((p) => p.page);
  if (empty.length === pages.length) {
    throw new Error("The PDF has no extractable text (it may be a scan)");
  }
  if (empty.length) {
    // src/documents/warnings.ts flags "no readable text" as important; keep the wording in step.
    warnings.push(`${empty.length === 1 ? "Page" : "Pages"} ${ranges(empty)} ${empty.length === 1 ? "has" : "have"} no readable text (possibly scanned images) and can't be searched.`);
  }
  const parseModel = llmUsed && models.size ? [...models].join(", ") : "unpdf";
  return { pages, pageCount: totalPages, parseMethod: llmUsed ? "llm" : "text", parseModel, warnings };
}
