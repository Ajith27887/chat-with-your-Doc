// Marks the warnings the user must see before trusting a document's answers.
// The texts are written in src/ingest/injection-check.ts (instruction-like
// text) and src/ingest/parse.ts (pages with no readable text); keep these
// patterns in step with them.
const IMPORTANT = [/reads like instructions to an AI/i, /no readable text/i];

export type Warning = { text: string; important: boolean };

export function classifyWarnings(warnings: string[]): Warning[] {
  return warnings.map((text) => ({ text, important: IMPORTANT.some((re) => re.test(text)) }));
}
