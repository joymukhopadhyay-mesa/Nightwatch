/**
 * `npm run seed`             -- reference data only (sources + trust priors, calendar, pricing, families, policy v1).
 *                               This is what a real deployment needs before its first trading day.
 * `npm run seed -- --demo`   -- the full simulated demo week (fictional companies). Refuses to run against a database
 *                               that already has policies, so it can never be mixed into a live pilot.
 */
import { getDb } from "@/lib/db/client";
import { seed } from "@/lib/seed/run";

async function main() {
  const demo = process.argv.includes("--demo");
  const db = await getDb(); // on PGlite this auto-seeds the demo; on Neon it only migrates
  const n = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM policies`))[0]?.n ?? 0;
  if (n > 0) {
    console.log(JSON.stringify({ db: db.kind, status: "already seeded", policies: n }));
    process.exit(0);
  }
  await seed(db, { demo });
  const counts = await db.query(`SELECT (SELECT count(*)::int FROM trades) AS trades, (SELECT count(*)::int FROM news_items) AS news, (SELECT count(*)::int FROM sources) AS sources, (SELECT count(*)::int FROM families) AS families`);
  console.log(JSON.stringify({ db: db.kind, demo, ...counts[0] }));
  process.exit(0);
}
main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
