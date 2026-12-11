import type { SearchResult } from "../search/retrieve.js";
import { MIN_QUOTE_CHARS, REFUSAL } from "./config.js";
import type { ModelReply } from "./answer-model.js";

// Gate 3 (Step 12e): check every citation against the chunks that were sent.
// A citation survives only if its ref is one of those chunks and its quote is
// really in that chunk's text. An answer with no surviving citation becomes
// the refusal.

export type CheckedCitation = {
  chunkId: string;
  quote: string;
  documentId: string;
  documentTitle: string;
  versionNumber: number;
  pageStart: number | null;
  pageEnd: number | null;
};

export type CheckedReply =
  | { status: "answered"; answer: string; citations: CheckedCitation[] }
  | { status: "not_found"; answer: string; citations: [] };

// Makes a quote and a chunk comparable. Both sides go through the same steps,
// and the check is a substring test, so this never lets in text that isn't
// there:
//   - NFKC, curly quotes and dashes to plain ones, case folded;
//   - `&lt;` back to `<` (the fence escape, see prompt.ts);
//   - markdown table and emphasis marks (| * _ ` #) count as spaces, so a
//     quoted table row "North 410 482" matches "| North | 410 | 482 |";
//   - runs of whitespace become one space.
export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/&lt;/gi, "<")
    .replace(/[|*_`#]/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const REFUSED: CheckedReply = { status: "not_found", answer: REFUSAL, citations: [] };

export function checkCitations(reply: ModelReply | null, refs: ReadonlyMap<string, SearchResult>): CheckedReply {
  if (!reply || reply.status !== "answered" || reply.answer.trim() === "") return REFUSED;

  // Valid citations, one per chunk (the first valid quote wins), numbered in
  // the order they first appear.
  const byRef = new Map<string, CheckedCitation>();
  for (const { ref, quote } of reply.citations) {
    const key = ref.trim().toLowerCase();
    const chunk = refs.get(key);
    if (!chunk || byRef.has(key)) continue;
    const q = normalizeForMatch(quote);
    if (q.length < MIN_QUOTE_CHARS) continue;
    if (!normalizeForMatch(chunk.content).includes(q)) continue;
    byRef.set(key, {
      chunkId: chunk.chunkId,
      quote: quote.trim(),
      documentId: chunk.documentId,
      documentTitle: chunk.documentTitle,
      versionNumber: chunk.versionNumber,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
    });
  }
  if (byRef.size === 0) return REFUSED;

  const number = new Map([...byRef.keys()].map((ref, i) => [ref, i + 1]));
  const answer = renumberMarkers(reply.answer, number);
  return { status: "answered", answer, citations: [...byRef.values()] };
}

// Rewrites inline refs ([c2], [c1, c3]) to citation numbers ([1], [1][2]).
// Refs whose citation was dropped (or never given) are removed, so the shown
// answer never points at an unchecked source.
export function renumberMarkers(answer: string, number: ReadonlyMap<string, number>): string {
  return answer
    .replace(/\s*\[\s*(c\d+(?:\s*[,;]\s*c\d+)*)\s*\]/gi, (_m, list: string) => {
      const nums = list
        .split(/[,;]/)
        .map((r) => number.get(r.trim().toLowerCase()))
        .filter((n): n is number => n !== undefined);
      return [...new Set(nums)].map((n) => `[${n}]`).join("").replace(/^(?=\[)/, " ");
    })
    .replace(/ +([.,;:!?])/g, "$1")
    .trim();
}
