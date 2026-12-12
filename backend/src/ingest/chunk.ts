import type { ParsedPage } from "./types.js";

// ~800 tokens of English. Well under gemini-embedding-2's input limit
// (EMBEDDING_MAX_INPUT_TOKENS), small enough for a citation to point at one
// passage.
export const CHUNK_TARGET_CHARS = 3200;
// A chunk starts with the previous chunk's last block if it's this short, so
// a sentence that spans a boundary is findable from both sides.
export const CHUNK_OVERLAP_MAX_CHARS = 400;
// A heading or a new page only starts a new chunk once the current one has
// this much text; short sections and short pages are kept together. Breaking
// at page boundaries keeps most chunks on one page, so citations can name it.
const MIN_CHARS_BEFORE_BREAK = 1000;

export type Chunk = {
  kind: "text" | "table";
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
};

type Block = { kind: "heading" | "text" | "table"; text: string; page: number | null; section: string | null };

// Splits a page's markdown into headings, tables (consecutive lines starting
// with "|") and paragraphs/lists (separated by blank lines).
function blocksOf(page: ParsedPage, sectionIn: string | null): { blocks: Block[]; section: string | null } {
  const blocks: Block[] = [];
  let section = sectionIn;
  let para: string[] = [];
  let table: string[] = [];
  const flushPara = () => {
    const text = para.join("\n").trim();
    if (text) blocks.push({ kind: "text", text, page: page.page, section });
    para = [];
  };
  const flushTable = () => {
    if (table.length) blocks.push({ kind: "table", text: table.join("\n"), page: page.page, section });
    table = [];
  };
  for (const raw of page.markdown.split("\n")) {
    const line = raw.trimEnd();
    if (/^\s*\|/.test(line)) {
      flushPara();
      table.push(line.trim());
      continue;
    }
    flushTable();
    const heading = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (heading) {
      flushPara();
      section = heading[2]!.replace(/\s*#+\s*$/, "").trim();
      blocks.push({ kind: "heading", text: line.trim(), page: page.page, section });
    } else if (line.trim() === "") {
      flushPara();
    } else {
      para.push(line);
    }
  }
  flushPara();
  flushTable();
  return { blocks, section };
}

// Breaks text longer than the target at sentence or line ends.
function splitLong(text: string): string[] {
  if (text.length <= CHUNK_TARGET_CHARS) return [text];
  const parts = text.match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const part of parts) {
    if (cur && cur.length + part.length > CHUNK_TARGET_CHARS) {
      out.push(cur.trim());
      cur = "";
    }
    // A single sentence longer than the target is cut at the target.
    for (let i = 0; i < part.length; i += CHUNK_TARGET_CHARS) {
      const piece = part.slice(i, i + CHUNK_TARGET_CHARS);
      if (cur && cur.length + piece.length > CHUNK_TARGET_CHARS) {
        out.push(cur.trim());
        cur = "";
      }
      cur += piece;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// The cells of one markdown table row: "| a | b |" → ["a", "b"].
function cellsOf(row: string): string[] {
  return row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

const isSeparatorRow = (row: string | undefined) => row !== undefined && cellsOf(row).every((c) => /^:?-{3,}:?$/.test(c));

// A table that continues from the previous page sometimes comes back from the
// model with an empty header row, even though PARSER_SYSTEM asks it to repeat
// the header (it did on one parse of the SEC filing and not on the next). When
// the first table on a page has a header of only empty cells, and the last
// table on the page before has the same number of columns and a named header,
// that header is copied in, so the continued rows keep their column names.
function repeatContinuedHeaders(blocks: Block[]): Block[] {
  let prevTable: Block | null = null;
  return blocks.map((block) => {
    if (block.kind !== "table") return block;
    const prev = prevTable;
    let out = block;
    const lines = block.text.split("\n");
    const header = lines[0]!;
    const firstOnPage = prev === null || prev.page !== block.page;
    const continuesPrev = prev !== null && block.page !== null && prev.page === block.page - 1;
    if (firstOnPage && continuesPrev && isSeparatorRow(lines[1]) && cellsOf(header).every((c) => c === "")) {
      const prevHeader = prev.text.split("\n")[0]!;
      const named = cellsOf(prevHeader).some((c) => c !== "");
      if (named && cellsOf(prevHeader).length === cellsOf(header).length) {
        out = { ...block, text: [prevHeader, ...lines.slice(1)].join("\n") };
      }
    }
    prevTable = out;
    return out;
  });
}

function pageRange(blocks: Block[]) {
  const pages = blocks.map((b) => b.page).filter((p): p is number => p !== null);
  if (pages.length === 0) return { pageStart: null, pageEnd: null };
  return { pageStart: Math.min(...pages), pageEnd: Math.max(...pages) };
}

// A table as one or more chunks of whole rows, each repeating the header
// (and its --- separator line) so every chunk can be read on its own.
function tableChunks(block: Block): Chunk[] {
  const lines = block.text.split("\n");
  const hasSeparator = lines.length > 1 && /^\|?\s*:?-{3,}/.test(lines[1]!.replace(/^\|\s*/, ""));
  const header = hasSeparator ? lines.slice(0, 2) : lines.slice(0, 1);
  const rows = lines.slice(header.length);
  const base = { kind: "table" as const, sectionTitle: block.section, pageStart: block.page, pageEnd: block.page };
  if (rows.length === 0) return [{ ...base, content: header.join("\n") }];
  const out: Chunk[] = [];
  let cur: string[] = [];
  const headerLen = header.join("\n").length;
  for (const row of rows) {
    const size = headerLen + cur.join("\n").length + row.length + 2;
    if (cur.length && size > CHUNK_TARGET_CHARS) {
      out.push({ ...base, content: [...header, ...cur].join("\n") });
      cur = [];
    }
    cur.push(row);
  }
  out.push({ ...base, content: [...header, ...cur].join("\n") });
  return out;
}

// Turns parsed pages into chunks in reading order. Text chunks are about
// CHUNK_TARGET_CHARS long; each table becomes its own chunk(s).
export function chunkPages(pages: ParsedPage[]): Chunk[] {
  const parsed: Block[] = [];
  let section: string | null = null;
  for (const page of pages) {
    const r = blocksOf(page, section);
    parsed.push(...r.blocks);
    section = r.section;
  }
  const blocks = repeatContinuedHeaders(parsed);

  const chunks: Chunk[] = [];
  let cur: Block[] = [];
  // How many blocks at the start of `cur` were carried over as overlap.
  let carried = 0;
  const size = () => cur.reduce((n, b) => n + b.text.length + 2, 0);
  const flush = ({ overlap }: { overlap: boolean }) => {
    // A chunk of nothing but headings, or of only the overlap, adds nothing.
    if (cur.slice(carried).some((b) => b.kind !== "heading")) {
      chunks.push({
        kind: "text",
        // The section the chunk's first non-heading text is in.
        sectionTitle: cur.find((b) => b.kind !== "heading")?.section ?? null,
        ...pageRange(cur),
        content: cur.map((b) => b.text).join("\n\n"),
      });
    }
    const last = cur.at(-1);
    const carry = overlap && cur.length > carried && last?.kind === "text" && last.text.length <= CHUNK_OVERLAP_MAX_CHARS;
    cur = carry ? [last] : [];
    carried = cur.length;
  };

  for (const block of blocks) {
    if (block.kind === "table") {
      flush({ overlap: false });
      chunks.push(...tableChunks(block));
      continue;
    }
    const newPage = cur.length > 0 && block.page !== null && cur.at(-1)!.page !== block.page;
    if ((block.kind === "heading" || newPage) && size() >= MIN_CHARS_BEFORE_BREAK) {
      // No overlap across a section or page break.
      flush({ overlap: false });
    }
    for (const text of block.kind === "text" ? splitLong(block.text) : [block.text]) {
      const piece = { ...block, text };
      if (cur.length && size() + text.length + 2 > CHUNK_TARGET_CHARS) flush({ overlap: true });
      cur.push(piece);
    }
  }
  flush({ overlap: false });
  return chunks.filter((c) => c.content.trim());
}
