import { sql } from "drizzle-orm";
import { db, pool } from "../db/client.js";

try {
  const result = await db.execute(sql`select 1 as ok`);
  console.log(result.rows);
} finally {
  await pool.end();
}
