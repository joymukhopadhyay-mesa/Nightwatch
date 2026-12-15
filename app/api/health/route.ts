/** Public health. Reads Postgres only -- never calls the broker or the model. */
import { getDb } from "@/lib/db/client";
import { degradations, env } from "@/lib/env";
import { json } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const e = env();
  try {
    const db = await getDb();
    const jobs = await db.query<{ job: string; status: string; started_at: string }>(`SELECT DISTINCT ON (job) job, status, started_at FROM job_runs ORDER BY job, started_at DESC`);
    const snap = (await db.query<{ taken_at: string }>(`SELECT taken_at FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0];
    const st = await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM system_state WHERE key IN ('trading_enabled','data_origin','entries_halted_until')`);
    return json({
      status: "ok",
      paper_only: true,
      modes: e.modes,
      degraded: degradations(e).map((d) => ({ key: d.key, message: d.message })),
      last_snapshot_at: snap?.taken_at ?? null,
      state: Object.fromEntries(st.map((s) => [s.key, s.value])),
      jobs: Object.fromEntries(jobs.map((j) => [j.job, { status: j.status, at: j.started_at }])),
    });
  } catch (err) {
    return json({ status: "down", error: err instanceof Error ? err.message : String(err) });
  }
}
