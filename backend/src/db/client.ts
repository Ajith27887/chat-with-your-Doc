import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../env.js";

// One pool and one db instance shared across the whole backend.
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  // Search always filters by user and active version. relaxed_order makes HNSW
  // keep scanning until enough rows pass the filter (bounded by
  // hnsw.max_scan_tuples). Results can come back slightly out of order, so
  // retrieval must re-sort by distance in an outer query.
  options: "-c hnsw.iterative_scan=relaxed_order",
});

export const db = drizzle({ client: pool });
