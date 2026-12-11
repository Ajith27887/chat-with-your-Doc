// Applies every pending migration in backend/drizzle: `npm run migrate`.
//
// Uses drizzle-orm's migrator with the shared pool, so it reads DATABASE_URL
// through env.ts and records applied migrations in the same
// drizzle.__drizzle_migrations table as drizzle-kit. Exits non-zero on any
// error.
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, pool } from "../db/client.js";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

async function appliedCount(): Promise<number> {
  // Two queries: Postgres resolves table names while planning, so a single
  // CASE guard would still fail on a fresh database without the table.
  const exists = await db.execute(
    sql`select to_regclass('drizzle.__drizzle_migrations') is not null as ok`,
  );
  if (!exists.rows[0]!.ok) return 0;
  const { rows } = await db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
  return rows[0]!.n as number;
}

try {
  const before = await appliedCount();
  await migrate(db, { migrationsFolder });
  const after = await appliedCount();
  // Generated migrations can't insert rows; name this database here.
  await db.execute(sql`insert into app_instance default values on conflict do nothing`);
  console.log(`Migrations applied: ${after - before} new, ${after} total.`);
} catch (e) {
  console.error("Migration failed:", e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
