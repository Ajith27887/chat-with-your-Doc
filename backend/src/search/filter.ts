import { type SQL, sql } from "drizzle-orm";
import { HttpError } from "../errors.js";

// The one definition of "chunks this user may search" (Step 11a). Both
// vectorSearch() and ftsSearch() use it, so the two can never drift apart.
//
// Expects the chunks table aliased as `c`. A chunk is searchable when:
//   - it belongs to the user (c.user_id, and the version's user_id too);
//   - its version is the active one and is ready;
//   - with documentIds, its version belongs to one of those documents.
//
// The IN-subquery shape is deliberate: the HNSW plan in vectorSearch() was
// tuned around it (see test-search.ts).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Throws 400 for any id that isn't a UUID. Returns the ids lower-cased and
// de-duplicated.
export function validateDocumentIds(documentIds: readonly string[]): string[] {
  const bad = documentIds.filter((id) => typeof id !== "string" || !UUID.test(id));
  if (bad.length > 0) throw new HttpError(400, "documentIds must be UUIDs");
  return [...new Set(documentIds.map((id) => id.toLowerCase()))];
}

export function searchableChunksFilter(userId: string, documentIds?: readonly string[]): SQL {
  let documentFilter = sql``;
  if (documentIds !== undefined) {
    const ids = validateDocumentIds(documentIds);
    // One array parameter: drizzle would expand a JS array into ($1, $2, …),
    // so bind a Postgres array literal instead. The ids are validated UUIDs,
    // so the literal needs no quoting.
    documentFilter = sql` AND v.document_id = ANY(${`{${ids.join(",")}}`}::uuid[])`;
  }
  return sql`c.user_id = ${userId}
        AND c.version_id IN (
          SELECT v.id FROM document_versions v
          WHERE v.user_id = ${userId} AND v.is_active AND v.status = 'ready'${documentFilter}
        )`;
}
