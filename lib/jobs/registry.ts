/**
 * The 10 scheduled jobs (§12.3) and the standard wrapper every one of them runs through:
 *   bearer auth -> advisory lock -> job_runs row -> market-state check -> work -> close row -> release.
 * Every job returns HTTP 200 (with a status in the body) except on an auth failure, so a scheduler
 * never retries a run that was deliberately skipped.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { marketState } from "@/lib/broker/calendar";
import { now as clockNow } from "@/lib/clock";
import { ports } from "@/lib/container";
import { getDb, type Db } from "@/lib/db/client";
import { env } from "@/lib/env";
import { log, withRunContext } from "@/lib/log";
import { runAnalyse } from "@/lib/services/analyse";
import { runInboundPoll } from "@/lib/services/inbound";
import { runIngest } from "@/lib/services/ingest";
import { runExitSweep, runReconcile } from "@/lib/services/lifecycle";
import { runHealth, runLinkCheck, runPremarket } from "@/lib/services/ops";
import { runDailyReport } from "@/lib/services/report";
import { activePolicy, loadCalendar } from "@/lib/services/state";
import { runTradeCycle } from "@/lib/services/trading";

export type JobName = "news-poll" | "analyse" | "premarket" | "daily-report" | "trade-cycle" | "exit-sweep" | "reconcile" | "inbound-poll" | "health" | "link-check";

type MarketRule = "any" | "open" | "trading-day";

interface JobDef {
  market: MarketRule;
  run: (db: Db, now: Date) => Promise<{ detail: unknown; processed?: number; failed?: number; partial?: boolean }>;
}

const P = () => ports();

export const JOBS: Record<JobName, JobDef> = {
  "news-poll": {
    market: "any",
    run: async (db, now) => {
      const r = await runIngest(db, P(), now);
      return { detail: r, processed: r.inserted, failed: r.failedSources, partial: r.failedSources > 0 };
    },
  },
  analyse: {
    market: "any",
    run: async (db, now) => {
      const r = await runAnalyse(db, P().llm, now);
      return { detail: r, processed: r.classified, failed: r.failed, partial: r.failed > 0 };
    },
  },
  premarket: { market: "trading-day", run: async (db, now) => ({ detail: await runPremarket(db, P().broker, now) }) },
  "daily-report": { market: "any", run: async (db, now) => ({ detail: await runDailyReport(db, P(), now) }) },
  "trade-cycle": {
    market: "open",
    run: async (db, now) => {
      const r = await runTradeCycle(db, P().broker, now);
      return { detail: { ...r, funnel: { read: r.read, tickers: r.tickers, actionable: r.actionable, traded: r.traded } }, processed: r.traded };
    },
  },
  "exit-sweep": {
    market: "open",
    run: async (db, now) => {
      const r = await runExitSweep(db, P().broker, now);
      return { detail: r, processed: r.exits.length, failed: r.exits.filter((x) => x.result === "FAILED").length };
    },
  },
  reconcile: {
    market: "any",
    run: async (db, now) => {
      const r = await runReconcile(db, P().broker, now);
      return { detail: r, processed: r.pendingResolved + r.closedByBracket + r.closingResolved, failed: r.orphans.length + r.ghosts.length };
    },
  },
  "inbound-poll": {
    market: "any",
    run: async (db, now) => {
      const r = await runInboundPoll(db, P(), now);
      return { detail: r, processed: r.processed.length };
    },
  },
  health: {
    market: "any",
    run: async (db) => {
      const r = await runHealth(db, P().broker);
      return { detail: r, partial: r.status !== "ok" };
    },
  },
  "link-check": {
    market: "any",
    run: async (db) => {
      const r = await runLinkCheck(db);
      return { detail: r, processed: r.checked, failed: r.broken.length, partial: r.broken.length > 0 }; // blocked and listing links are reported in detail but are not failures
    },
  },
};

export function isJobName(s: string): s is JobName {
  return Object.prototype.hasOwnProperty.call(JOBS, s);
}

function safeEqual(a: string, b: string): boolean {
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && timingSafeEqual(A, B);
}

/** Bearer auth. With no CRON_SECRET configured, jobs are open only in fake mode (local demo); with real adapters they are closed. */
export function authorise(header: string | null): boolean {
  const e = env();
  if (!e.cronSecret) return e.useFakes;
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return !!m && safeEqual(m[1]!.trim(), e.cronSecret);
}

export interface JobResponse {
  job: JobName;
  run_id: string | null;
  status: "SUCCESS" | "PARTIAL" | "FAILED" | "SKIPPED_LOCKED" | "SKIPPED_MARKET_CLOSED";
  duration_ms: number;
  detail?: unknown;
  error?: string;
}

export async function runJob(job: JobName, opts: { db?: Db; now?: Date; force?: boolean } = {}): Promise<JobResponse> {
  const t0 = Date.now();
  const db = opts.db ?? (await getDb());
  const def = JOBS[job];
  const lock = await db.withAdvisoryLock(`nightwatch:${job}`, async (): Promise<JobResponse> => {
    const now = opts.now ?? clockNow();
    const runId = randomUUID();
    const pol = await activePolicy(db).catch(() => null);
    await db.query(`INSERT INTO job_runs (id, job, started_at, status, policy_version) VALUES ($1,$2,$3,'RUNNING',$4)`, [runId, job, now.toISOString(), pol?.version ?? null]);
    const close = async (status: JobResponse["status"], detail: unknown, processed = 0, failed = 0, error?: string): Promise<JobResponse> => {
      const ms = Date.now() - t0;
      await db.query(`UPDATE job_runs SET status = $2, finished_at = $3, duration_ms = $4, items_processed = $5, items_failed = $6, detail = $7, error = $8 WHERE id = $1`, [
        runId, status, new Date(now.getTime() + ms).toISOString(), ms, processed, failed, JSON.stringify(detail ?? null), error ?? null,
      ]);
      return { job, run_id: runId, status, duration_ms: ms, detail, error };
    };
    return withRunContext({ runId, job }, async () => {
      try {
        // Market-state check from the exchange calendar (never naive weekday arithmetic).
        if (def.market !== "any" && !opts.force) {
          const ms = marketState(await loadCalendar(db), now);
          if (def.market === "open" && !ms.isOpen) return close("SKIPPED_MARKET_CLOSED", { market: "CLOSED", trading_date: ms.tradingDate, next_open: ms.nextOpen?.toISOString() ?? null });
          if (def.market === "trading-day" && !ms.session) return close("SKIPPED_MARKET_CLOSED", { market: "NO_SESSION", trading_date: ms.tradingDate });
        }
        const r = await def.run(db, now);
        log.info("job.done", { job, processed: r.processed ?? 0, failed: r.failed ?? 0 });
        return close(r.partial ? "PARTIAL" : "SUCCESS", r.detail, r.processed ?? 0, r.failed ?? 0);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.error("job.failed", { job, error: msg });
        return close("FAILED", null, 0, 1, msg);
      }
    });
  });
  if (!lock.acquired) {
    // Overlap: record it so the ops view shows the skip, then return 200.
    const runId = randomUUID();
    await db.query(`INSERT INTO job_runs (id, job, started_at, finished_at, status, duration_ms) VALUES ($1,$2,$3,$3,'SKIPPED_LOCKED',0)`, [runId, job, clockNow().toISOString()]).catch(() => undefined);
    return { job, run_id: runId, status: "SKIPPED_LOCKED", duration_ms: Date.now() - t0 };
  }
  return lock.value;
}
