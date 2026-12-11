// Runs one test script against its own fresh database, upload folder and job
// queue names: `tsx src/scripts/run-isolated.ts src/scripts/test-x.ts [args]`.
//
// 1. Creates database chatdocs_test_<random> on the server in DATABASE_URL.
// 2. Migrates it (in a child process, so nothing here connects to the dev
//    database through db/client.ts).
// 3. Makes an empty UPLOAD_DIR under the OS temp folder.
// 4. Runs the script with DATABASE_URL, UPLOAD_DIR and QUEUE_PREFIX pointing
//    at those, so a dev server running at the same time never sees its rows,
//    files or jobs.
// 5. Drops the database and removes the folder, also on failure or Ctrl-C.
//
// Never import db/client.ts here: it would open a pool to the dev database.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { env } from "../env.js";

const [script, ...args] = process.argv.slice(2);
if (!script) {
  console.error("usage: run-isolated.ts <script.ts> [args…]");
  process.exit(2);
}

const backendDir = fileURLToPath(new URL("../..", import.meta.url));
const tsx = path.join(backendDir, "node_modules", ".bin", "tsx");

const devUrl = new URL(env.DATABASE_URL);
const devDbName = devUrl.pathname.slice(1);
const suffix = randomBytes(4).toString("hex");
const testDbName = `chatdocs_test_${suffix}`;
const testUrl = new URL(env.DATABASE_URL);
testUrl.pathname = `/${testDbName}`;
const adminUrl = new URL(env.DATABASE_URL);
adminUrl.pathname = "/postgres";

// The only names this script will ever drop.
const SAFE_NAME = /^chatdocs_test_[0-9a-f]{8}$/;
function assertDroppable(name: string) {
  if (!SAFE_NAME.test(name) || name === devDbName) {
    throw new Error(`refusing to drop database ${JSON.stringify(name)}`);
  }
}

async function admin<T>(run: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

let uploadDir: string | null = null;
let created = false;
let cleaning: Promise<void> | null = null;
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    if (created) {
      assertDroppable(testDbName);
      await admin((c) => c.query(`DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE)`)).catch((err) =>
        console.error(`could not drop ${testDbName}:`, err),
      );
    }
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
  })();
  return cleaning;
}

let child: ReturnType<typeof spawn> | null = null;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    child?.kill(signal);
    void cleanup().finally(() => process.exit(130));
  });
}

function run(cmd: string, argv: string[], extraEnv: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    child = spawn(cmd, argv, { cwd: backendDir, stdio: "inherit", env: { ...process.env, ...extraEnv } });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

let exitCode = 1;
try {
  assertDroppable(testDbName);
  await admin((c) => c.query(`CREATE DATABASE "${testDbName}"`));
  created = true;
  uploadDir = await mkdtemp(path.join(tmpdir(), `chatdocs-test-uploads-${suffix}-`));
  const testEnv = {
    DATABASE_URL: testUrl.toString(),
    UPLOAD_DIR: uploadDir,
    QUEUE_PREFIX: `test-${suffix}-`,
  };
  console.log(`[isolated] database ${testDbName}, uploads ${uploadDir}, queue prefix ${testEnv.QUEUE_PREFIX}`);
  const migrated = await run(tsx, ["src/scripts/migrate.ts"], testEnv);
  if (migrated !== 0) throw new Error("migrations failed");
  exitCode = await run(tsx, [script, ...args], testEnv);
} catch (err) {
  console.error("[isolated]", err);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
