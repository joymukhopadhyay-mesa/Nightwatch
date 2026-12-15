import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import type { Db } from "@/lib/db/client";

function migrationsDir(): string {
  const candidates = [path.join(process.cwd(), "migrations"), path.join(__dirname, "../../migrations")];
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error("migrations directory not found");
}

/** Applies every migrations/*.sql not yet recorded in schema_migrations, in filename order. Idempotent. */
export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ name: string }>(`SELECT name FROM schema_migrations`)).map((r) => r.name));
  const dir = migrationsDir();
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = readFileSync(path.join(dir, f), "utf8");
    await db.exec(sql);
    await db.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [f]);
    applied.push(f);
  }
  return applied;
}
