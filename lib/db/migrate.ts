import type { Db } from "@/lib/db/client";
import { MIGRATIONS } from "@/lib/db/migrations.generated";

/** Applies every embedded migration not yet recorded in schema_migrations, in filename order. Idempotent. */
export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ name: string }>(`SELECT name FROM schema_migrations`)).map((r) => r.name));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    await db.exec(m.sql);
    await db.query(`INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [m.name]);
    applied.push(m.name);
  }
  return applied;
}
