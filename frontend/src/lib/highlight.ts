// Finds a citation's quote in its chunk text, the way the backend checked it
// (normalizeForMatch in backend/src/chat/gate3.ts): case-insensitive, curly
// quotes and dashes as plain ones, markdown table and emphasis marks
// (| * _ ` #) as spaces, and runs of whitespace as one space. Normalizes
// character by character, so a match maps back to a range of the original.

function normChar(c: string): string {
  let s = c.normalize("NFKC");
  s = s.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"').replace(/[‐-―−]/g, "-");
  s = s.replace(/[|*_`#]/g, " ").toLowerCase();
  return s.replace(/\s+/g, " ");
}

// The normalized text, and for each of its characters the index in `text`.
function normalizeWithMap(text: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    for (const ch of normChar(text[i]!)) {
      if (ch === " " && (norm === "" || norm.endsWith(" "))) continue;
      norm += ch;
      map.push(i);
    }
  }
  return { norm, map };
}

export function normalizeQuote(quote: string): string {
  return normalizeWithMap(quote.replace(/&lt;/gi, "<")).norm.trim();
}

// [start, end) of the quote in `text`, or null.
export function findQuote(text: string, quote: string): [number, number] | null {
  const q = normalizeQuote(quote);
  if (q === "") return null;
  const { norm, map } = normalizeWithMap(text);
  const at = norm.indexOf(q);
  if (at === -1) return null;
  return [map[at]!, map[at + q.length - 1]! + 1];
}

// A markdown table row's cells, or null if the line isn't a table row.
export function tableCells(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith("|")) return null;
  return t.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

export function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

// Whether a table row is (part of) the quote: the row's text is in the quote,
// or the quote is in the row.
export function rowMatchesQuote(cells: string[], quote: string): boolean {
  const row = normalizeQuote(cells.join(" "));
  const q = normalizeQuote(quote);
  return row !== "" && q !== "" && (q.includes(row) || row.includes(q));
}
