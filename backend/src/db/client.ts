import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../env.js";

// One pool and one db instance shared across the whole backend.
export const pool = new Pool({ connectionString: env.DATABASE_URL });

export const db = drizzle({ client: pool });
