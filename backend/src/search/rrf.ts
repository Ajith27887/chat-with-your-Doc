// Reciprocal Rank Fusion (Step 11e).
//
// For each id: score = Σ 1 / (k + rank) over the lists it appears in, with
// rank starting at 1. Ids are de-duplicated, sorted by score (ties by id, so
// the order is deterministic) and cut to topN.
//
// An RRF score only orders results. It says nothing about how relevant the
// best one is, so refusal decisions must use raw similarity and full-text hits.

export const RRF_K = 60;

export type RrfEntry = { id: string; score: number; ranks: (number | null)[] };

export function rrfMerge(
  lists: readonly (readonly string[])[],
  opts: { k?: number; topN?: number } = {},
): RrfEntry[] {
  const { k = RRF_K, topN = 8 } = opts;
  const byId = new Map<string, RrfEntry>();
  lists.forEach((list, li) => {
    const seen = new Set<string>();
    list.forEach((id, i) => {
      // A list repeating an id counts only its first (best) position.
      if (seen.has(id)) return;
      seen.add(id);
      let entry = byId.get(id);
      if (!entry) {
        entry = { id, score: 0, ranks: lists.map(() => null) };
        byId.set(id, entry);
      }
      const rank = i + 1;
      entry.ranks[li] = rank;
      entry.score += 1 / (k + rank);
    });
  });
  return [...byId.values()]
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, topN);
}
