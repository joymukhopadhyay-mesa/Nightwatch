/** `npm run migrate` -- apply migrations to DATABASE_URL (Neon). Without DATABASE_URL it migrates a throwaway PGlite to prove the SQL. */
import { getDb } from "@/lib/db/client";
import { migrate } from "@/lib/db/migrate";
import { env } from "@/lib/env";

async function main() {
  const e = env();
  const db = await getDb(); // getDb already migrates; run again to report (idempotent)
  const applied = await migrate(db);
  console.log(JSON.stringify({ db: e.modes.db, applied_now: applied, status: "up to date" }));
  process.exit(0);
}
main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
