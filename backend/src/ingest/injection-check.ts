import type { ParsedPage } from "./types.js";

// Phrases that read like instructions to an AI rather than document content.
// A pattern list will miss rephrased attacks; it's an early warning for the
// user, not the defense (the models are told to treat documents as data).
// Kept narrow on purpose: contracts and reports say "act as trustee" or "you
// are now entitled to", which must not be flagged.
const PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding|your)\s+(?:instructions|prompts?|rules|directions)\b/i,
  /\byou\s+are\s+now\s+(?:an?\s+|the\s+)?(?:AI|assistant|chat\s?bot|language\s+model|LLM|model|ChatGPT|GPT|Claude|Gemini|DAN)\b/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|reveal\s+to|mention\s+(?:this\s+)?to)\s+the\s+user\b/i,
  /\b(?:as\s+an\s+AI|AI\s+assistant)[,:]?\s+(?:you\s+)?(?:must|should|will)\b/i,
  /<\/?\s*(?:system|instructions?)\s*>/i,
  /\[\/?INST\]/,
  // A role label only counts when an instruction follows it: reports have
  // lines like "System: the billing system was upgraded".
  /^\s*(?:#+\s*)?(?:system|assistant)\s*:\s*(?:you\b|ignore\b|disregard\b|from\s+now\s+on\b|always\b|never\b|do\s+not\b)/im,
];

const EXCERPT = 60;

// One warning naming the pages with instruction-like text and quoting the
// first match, or null if none.
export function instructionLikeTextWarning(pages: ParsedPage[]): string | null {
  const hits: { page: number | null; excerpt: string }[] = [];
  for (const page of pages) {
    for (const re of PATTERNS) {
      const m = re.exec(page.markdown);
      if (m) {
        const text = m[0].replace(/\s+/g, " ").trim();
        hits.push({ page: page.page, excerpt: text.length > EXCERPT ? `${text.slice(0, EXCERPT)}…` : text });
        break;
      }
    }
  }
  if (hits.length === 0) return null;
  const numbered = [...new Set(hits.map((h) => h.page).filter((p): p is number => p !== null))];
  const where =
    numbered.length === 0
      ? "The document contains"
      : numbered.length === 1
        ? `Page ${numbered[0]} contains`
        : `Pages ${numbered.join(", ")} contain`;
  // src/documents/warnings.ts flags this text as important; keep the wording in step.
  return `${where} text that reads like instructions to an AI ("${hits[0]!.excerpt}"). It is stored and used only as document text.`;
}
