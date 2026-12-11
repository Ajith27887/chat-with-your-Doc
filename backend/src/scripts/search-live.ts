// Runs retrieval (Step 11) with the real Gemini embedder against documents
// already in the database: `npm run search:live -- --user <id> [--questions file.json]`.
//
// First ingest a document and keep it: `npm run ingest:live -- [file.pdf] --keep`
// prints the user id to pass here. Without --questions it asks the built-in
// questions for the 3-page sample report. A questions file is a JSON array of
// { "question": string, "expectedPage": number | null, "expectTop"?: string,
// "why"?: string }; expectedPage null marks an off-topic question.
//
// For each question it prints the merged results and bestSimilarity, and
// PASS/FAIL for "the expected page is in the results" and, with expectTop,
// "the top result covers that page and contains that text" (a small document
// returns every chunk, so only the top result says anything there). The on-topic vs
// off-topic bestSimilarity values are what Step 12's refusal threshold is
// chosen from. Exits 1 if an expected page is missing. Calls a paid API
// (one embedding per question).
import { readFile } from "node:fs/promises";
import { pool } from "../db/client.js";
import { searchChunks } from "../search/retrieve.js";

type LiveQuestion = { question: string; expectedPage: number | null; expectTop?: string; why?: string };

const SAMPLE_QUESTIONS: LiveQuestion[] = [
  { question: "How is the company expected to perform next quarter?", expectedPage: 3, expectTop: "fourth quarter", why: "paraphrase (vector)" },
  { question: "clause 14.2(b)", expectedPage: 2, expectTop: "Clause 14.2(b)", why: "exact term (full-text)" },
  { question: "North Q3 482", expectedPage: 2, expectTop: "| North | 410 | 482 |", why: "table figure (full-text)" },
  { question: "What was the North region's revenue in Q3?", expectedPage: 2, expectTop: "| North | 410 | 482 |", why: "natural table question (key terms)" },
  { question: "What is the recipe for chocolate cake?", expectedPage: null, why: "off-topic" },
];

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const userId = flag("--user");
if (!userId) {
  console.error("usage: npm run search:live -- --user <id> [--questions file.json]");
  process.exit(2);
}
const questionsFile = flag("--questions");
const questions: LiveQuestion[] = questionsFile
  ? (JSON.parse(await readFile(questionsFile, "utf8")) as LiveQuestion[])
  : SAMPLE_QUESTIONS;

let failed = 0;
const summary: { question: string; why: string; best: number | null; onTopic: boolean }[] = [];
try {
  for (const q of questions) {
    const { results, bestSimilarity, keyTerms } = await searchChunks(userId, q.question);
    console.log(`\nQ: ${q.question}  [${q.why ?? ""}]`);
    console.log(`   bestSimilarity ${bestSimilarity?.toFixed(4) ?? "null"}   keyTerms ${JSON.stringify(keyTerms)}`);
    results.forEach((r, i) => {
      const pages = r.pageStart === r.pageEnd ? `p${r.pageStart}` : `p${r.pageStart}–${r.pageEnd}`;
      console.log(
        `   ${i + 1}. ${pages.padEnd(7)} ${r.kind.padEnd(5)} sim ${r.similarity.toFixed(4)} ` +
          `fts ${r.ftsMatched ? "yes" : "no "} key ${r.keyTermMatched ? "yes" : "no "} rrf ${r.rrfScore.toFixed(5)}  ` +
          `${r.documentTitle} v${r.versionNumber}: ${r.content.replace(/\s+/g, " ").slice(0, 60)}`,
      );
    });
    if (q.expectedPage !== null) {
      const page = q.expectedPage;
      const covers = (r: (typeof results)[number]) =>
        r.pageStart !== null && r.pageStart <= page && page <= (r.pageEnd ?? r.pageStart);
      const hit = results.some(covers);
      console.log(`   ${hit ? "PASS" : "FAIL"}  expected page ${page} in the results`);
      if (!hit) failed++;
      if (q.expectTop !== undefined) {
        const top = results[0];
        const ok = top !== undefined && covers(top) && top.content.includes(q.expectTop);
        console.log(`   ${ok ? "PASS" : "FAIL"}  top result covers page ${page} and contains ${JSON.stringify(q.expectTop)}`);
        if (!ok) failed++;
      }
    }
    summary.push({ question: q.question, why: q.why ?? "", best: bestSimilarity, onTopic: q.expectedPage !== null });
  }
} finally {
  await pool.end();
}

console.log("\nbestSimilarity by question:");
for (const s of summary) {
  console.log(`  ${s.onTopic ? "on-topic " : "off-topic"} ${s.best?.toFixed(4) ?? "null  "}  ${s.question} [${s.why}]`);
}
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
