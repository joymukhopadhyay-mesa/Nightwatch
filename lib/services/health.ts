/** Health snapshot shared by /api/health (machine-readable) and /health (the page). Reads Postgres only -- never calls the broker or the model. */
import { getDb } from "@/lib/db/client";
import { degradations, env } from "@/lib/env";

export type HealthJob = { status: string; at: string };
/** Latest link-check run: how many trade links it looked at and how they split (see runLinkCheck). */
export type LinkCheckSummary = { checked: number; broken: number; blocked: number; listing: number };
export type Health =
  | {
      status: "ok";
      paper_only: true;
      modes: Record<string, string>;
      degraded: { key: string; message: string }[];
      last_snapshot_at: string | null;
      state: Record<string, unknown>;
      jobs: Record<string, HealthJob>;
      link_check: LinkCheckSummary | null;
    }
  | { status: "down"; error: string };

export async function getHealth(): Promise<Health> {
  const e = env();
  try {
    const db = await getDb();
    const jobs = await db.query<{ job: string; status: string; started_at: string }>(`SELECT DISTINCT ON (job) job, status, started_at FROM job_runs ORDER BY job, started_at DESC`);
    const snap = (await db.query<{ taken_at: string }>(`SELECT taken_at FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0];
    const st = await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM system_state WHERE key IN ('trading_enabled','data_origin','entries_halted_until')`);
    const lc = (await db.query<{ detail: { checked?: number; broken?: unknown[]; blocked?: unknown[]; listing?: unknown[] } | null }>(`SELECT detail FROM job_runs WHERE job = 'link-check' ORDER BY started_at DESC LIMIT 1`))[0]?.detail;
    return {
      status: "ok",
      paper_only: true,
      modes: e.modes,
      degraded: degradations(e).map((d) => ({ key: d.key, message: d.message })),
      last_snapshot_at: snap?.taken_at ?? null,
      state: Object.fromEntries(st.map((s) => [s.key, s.value])),
      jobs: Object.fromEntries(jobs.map((j) => [j.job, { status: j.status, at: j.started_at }])),
      link_check: lc ? { checked: lc.checked ?? 0, broken: lc.broken?.length ?? 0, blocked: lc.blocked?.length ?? 0, listing: lc.listing?.length ?? 0 } : null,
    };
  } catch (err) {
    return { status: "down", error: err instanceof Error ? err.message : String(err) };
  }
}
