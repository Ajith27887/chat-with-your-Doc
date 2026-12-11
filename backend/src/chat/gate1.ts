import type { SearchResponse } from "../search/retrieve.js";

// Gate 1 (Step 12b): answer or refuse before the model is called.
//
// Answer when there are results and either the closest chunk is similar
// enough, or some chunk matched the strict full-text search (every word of
// the question). keyTermMatched and rrfScore are ranking signals only and are
// never read here.
export function shouldAnswer(search: SearchResponse, minSimilarity: number): boolean {
  if (search.results.length === 0) return false;
  if (search.bestSimilarity !== null && search.bestSimilarity >= minSimilarity) return true;
  return search.results.some((r) => r.ftsMatched);
}
