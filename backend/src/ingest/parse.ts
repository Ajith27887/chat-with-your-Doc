import mammoth from "mammoth";
import { extractText } from "unpdf";
import { classifyGeminiError } from "../gemini-errors.js";
import { htmlToMarkdown } from "./html-to-markdown.js";
import { ModelUnavailableError, type ParseResult, type PdfLlmParser } from "./types.js";

// Pages per model request. Small enough that one problem page sends little
// to the retries, and an 80-page file is 8 requests.
export const PDF_BATCH_PAGES = 10;
// Extra model requests per document (splits, single-page retries and
// rate-limit retries), on top of one per batch. Isolating one refused page in
// a 10-page batch by halving takes 8 (two per level), so small files get 10;
// larger ones get one per two pages.
export function extraParseBudget(totalPages: number): number {
  return Math.max(10, Math.ceil(totalPages / 2));
}
// Waits for a per-minute rate limit before retrying the same pages.
const MAX_RATE_LIMIT_WAITS = 3;
const MAX_RATE_LIMIT_WAIT_MS = 60_000;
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
  { pdfLlmParser, sleep = realSleep }: { pdfLlmParser: PdfLlmParser | null; sleep?: (ms: number) => Promise<void> },
): Promise<ParseResult> {
  if (mimeType === MIME.pdf) return parsePdf(buf, pdfLlmParser, sleep);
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

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function parsePdf(buf: Buffer, llm: PdfLlmParser | null, sleep: (ms: number) => Promise<void>): Promise<ParseResult> {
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
    // One request per batch, plus a budget of extra requests. A refused batch
    // is split in half, down to single pages, so one problem page doesn't
    // send its whole batch to the text layer. A page the model skipped (or
    // returned empty while the text layer has text) is retried once on its
    // own. A per-minute rate limit is waited out, never split: it isn't a
    // page problem. Only pages that still fail use the text layer.
    let extra = extraParseBudget(totalPages);
    let rateWaits = 0;
    let stopped = false;
    let budgetLogged = false;
    const missing = (page: number) => {
      const md = fromLlm.get(page);
      return md === undefined || (md.trim() === "" && (textLayer[page - 1] ?? "").trim() !== "");
    };
    // Takes one request from the budget for a retry; false when it's spent.
    const spend = () => {
      if (extra > 0) {
        extra--;
        return true;
      }
      if (!budgetLogged) {
        console.warn(`PDF: the retry budget (${extraParseBudget(totalPages)} requests) is spent; failing pages use the text layer`);
        budgetLogged = true;
      }
      return false;
    };
    const call = async (from: number, to: number): Promise<"ok" | "failed"> => {
      for (;;) {
        try {
          const result = await llm(base64, { from, to, totalPages });
          for (const [page, md] of result.pages) if (page >= from && page <= to) fromLlm.set(page, md);
          if (result.pages.size > 0) {
            models.add(result.model);
            if (result.model !== result.requestedModel) {
              switched.push({ from, to, requested: result.requestedModel, served: result.model });
            }
          }
          llmUsed = true;
          return "ok";
        } catch (err) {
          if (err instanceof ModelUnavailableError) {
            // Every later request would fail the same way.
            console.error(`PDF pages ${from}–${to}: model unavailable: ${err.message}`);
            stopped = true;
            return "failed";
          }
          const { kind, retryAfterMs } = classifyGeminiError(err);
          if (kind === "minute" && rateWaits < MAX_RATE_LIMIT_WAITS && spend()) {
            rateWaits++;
            const wait = Math.min(retryAfterMs ?? 20_000, MAX_RATE_LIMIT_WAIT_MS);
            console.warn(`PDF pages ${from}–${to}: per-minute rate limit; retrying the same pages in ${wait} ms`);
            await sleep(wait);
            continue;
          }
          console.error(`PDF pages ${from}–${to}: model transcription failed: ${err instanceof Error ? err.message : err}`);
          return "failed";
        }
      }
    };
    const transcribeRange = async (from: number, to: number, isRetry: boolean): Promise<void> => {
      if (stopped || (isRetry && !spend())) return;
      const outcome = await call(from, to);
      if (stopped) return;
      if (outcome === "failed") {
        if (from === to) return;
        const mid = Math.floor((from + to) / 2);
        await transcribeRange(from, mid, true);
        await transcribeRange(mid + 1, to, true);
        return;
      }
      if (from === to) return;
      for (let page = from; page <= to && !stopped; page++) {
        if (missing(page) && spend()) {
          console.warn(`PDF page ${page}: the model didn't return it in pages ${from}–${to}; retrying it alone`);
          await call(page, page);
        }
      }
    };
    for (let from = 1; from <= totalPages && !stopped; from += PDF_BATCH_PAGES) {
      await transcribeRange(from, Math.min(totalPages, from + PDF_BATCH_PAGES - 1), false);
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
