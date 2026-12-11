// Key terms of a question (Step 11 follow-up): the distinctive tokens that an
// exact-text search can match even when the rest of the question's words are
// not in the chunk. "What was the North region's revenue in Q3?" → North, Q3:
// the table row "| North | 410 | 482 |" has no word "revenue", so the strict
// full-text search (every word ANDed) misses it.
//
// Kept: tokens with a digit (482, 2023, Q3, 14.2(b)), and capitalized words
// (names, acronyms) other than the ones capitalized only because a question
// or sentence starts with them. Common lowercase words never count, so an OR
// over these terms can't match everything.
//
// A key-term match helps ranking only. It is not evidence that the answer is
// in the documents: only the strict full-text match (ftsMatched) is.

export const MAX_KEY_TERMS = 8;

// Words written with a capital only because they start a question or an
// instruction. Compared in lower case.
const CAPITALIZED_STOPWORDS = new Set([
  "what", "who", "whom", "whose", "how", "which", "when", "where", "why",
  "is", "are", "was", "were", "be", "do", "does", "did", "can", "could", "should", "would", "will", "may", "has", "have", "had",
  "the", "a", "an", "in", "on", "of", "for", "to", "and", "or", "by", "at", "from", "with", "if", "it", "this", "that", "these", "those",
  "i", "we", "you", "my", "our", "your",
  "please", "tell", "show", "list", "give", "summarize", "summarise", "explain", "describe", "compare", "find", "according",
]);

const count = (s: string, ch: string) => s.split(ch).length - 1;

// Removes punctuation around a token, but keeps brackets that belong to it:
// "14.2(b)?" → "14.2(b)", "(North)" → "North", "North's" → "North".
function cleanToken(raw: string): string {
  let t = raw;
  for (;;) {
    const before = t;
    t = t.replace(/^["'“‘[{]+/, "").replace(/["'”’\]},.!?;:]+$/, "");
    if (t.startsWith("(") && count(t, "(") > count(t, ")")) t = t.slice(1);
    if (t.endsWith(")") && count(t, ")") > count(t, "(")) t = t.slice(0, -1);
    if (t === before) break;
  }
  return t.replace(/['’]s$/i, "");
}

export function extractKeyTerms(question: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const raw of question.split(/\s+/)) {
    const t = cleanToken(raw);
    if (t === "") continue;
    const hasDigit = /\d/.test(t);
    const capitalized = /^\p{Lu}/u.test(t) && !CAPITALIZED_STOPWORDS.has(t.toLowerCase());
    if (!hasDigit && !capitalized) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(t);
    if (terms.length === MAX_KEY_TERMS) break;
  }
  return terms;
}
