/** §33.5 chaos checks, against the fakes. (INV-1 refuse-to-start is covered in tests/policy and scripts/smoke-test.) */
import { afterAll, describe, expect, it } from "vitest";
import { setClock } from "@/lib/clock";
import { resetPorts } from "@/lib/container";
import { createTestDb, setDbForProcess } from "@/lib/db/client";
import { runJob } from "@/lib/jobs/registry";
import { BrokerError } from "@/lib/ports";
import { getAlerts, getCompliance, getCosts, getDirectives, getRejections, getRisk, getStatus, getStream, getSummary, getTradeStories, getTrust, safe } from "@/lib/queries";
import { runReconcile } from "@/lib/services/lifecycle";
import { runTradeCycle } from "@/lib/services/trading";
import { et, makeWorld, type World } from "../helpers/world";

const MON = "2026-12-14";
afterAll(() => {
  setClock(null);
  resetPorts();
});

async function stageNews(w: World) {
  w.news.add("SEC EDGAR", { headline: "Halcyon Therapeutics receives FDA approval for its lead therapy in adult patients; $1.4bn peak sales", publishedAt: et(MON, "09:50"), cik: "0001900101" });
  setClock(et(MON, "10:00"));
  await runJob("news-poll", { db: w.db });
  await runJob("analyse", { db: w.db });
}

async function untilPendingSubmit(w: World) {
  for (let i = 0; i < 400; i++) {
    const r = await w.db.query(`SELECT 1 FROM orders WHERE status = 'PENDING_SUBMIT'`);
    if (r.length) return;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("write-ahead intent never appeared");
}

async function dashboardsRender() {
  const all = await Promise.all([getStatus, getSummary, (db: Parameters<typeof getStream>[0]) => getStream(db), (db: Parameters<typeof getTradeStories>[0]) => getTradeStories(db), getRejections, getRisk, getCompliance, getTrust, getDirectives, getCosts, getAlerts].map((f) => safe(f as never)));
  return all.every((r) => r.ok);
}

describe("§33.5 chaos", () => {
  for (const acceptedFirst of [false, true]) {
    it(`a trade cycle killed mid-flight (${acceptedFirst ? "after" : "before"} the broker accepted) leaves no duplicate order and no stale PENDING_SUBMIT`, async () => {
      const w = await makeWorld(et(MON, "10:00"));
      await stageNews(w);
      const real = w.broker.submitBracketBuy.bind(w.broker);
      // The process "dies" inside the submit call: the promise never settles, nothing after it runs.
      w.broker.submitBracketBuy = (req) => {
        if (acceptedFirst) void real(req);
        return new Promise(() => undefined);
      };
      void runTradeCycle(w.db, w.broker, et(MON, "10:00"));
      await untilPendingSubmit(w);
      // A fresh process takes over: the broker behaves again, reconcile runs on its normal cadence.
      w.broker.submitBracketBuy = real;
      const now = et(MON, "10:03");
      setClock(now);
      await runReconcile(w.db, w.broker, now);
      // The scheduler's retry of the cycle must not trade the same news again.
      setClock(et(MON, "10:05"));
      await runTradeCycle(w.db, w.broker, et(MON, "10:05"));
      const buys = w.broker.orders.filter((o) => o.side === "buy");
      expect(buys).toHaveLength(1);
      const stale = await w.db.query(`SELECT 1 FROM orders WHERE status = 'PENDING_SUBMIT' AND created_at < $1`, [new Date(et(MON, "10:05").getTime() - 120_000).toISOString()]);
      expect(stale).toHaveLength(0);
      expect((await w.db.query<{ status: string }>(`SELECT status FROM trades`)).map((t) => t.status)).toEqual(["OPEN"]);
    });
  }

  it("two schedulers firing the same job at once: one runs, one is skipped as locked", async () => {
    const w = await makeWorld(et(MON, "10:00"));
    await stageNews(w);
    const [a, b] = await Promise.all([runJob("trade-cycle", { db: w.db }), runJob("trade-cycle", { db: w.db })]);
    expect([a.status, b.status]).toContain("SKIPPED_LOCKED");
    expect(w.broker.orders.filter((o) => o.side === "buy").length).toBeLessThanOrEqual(1);
  });

  it("an invalid model key: ingestion continues, the backlog grows, dashboards render, an alert is raised", async () => {
    const w = await makeWorld(et(MON, "10:00"));
    w.llm.failNext = 1_000;
    w.news.add("SEC EDGAR", { headline: "Halcyon Therapeutics receives FDA approval; $1.4bn", publishedAt: et(MON, "09:50"), cik: "0001900101" });
    w.news.add("GlobeNewswire", { headline: "Quantel Systems (NASDAQ: QNTL) raises full-year revenue guidance to $3.1bn", publishedAt: et(MON, "09:52") });
    const ingest = await runJob("news-poll", { db: w.db });
    expect(ingest.status).not.toBe("FAILED");
    await runJob("analyse", { db: w.db });
    setClock(et(MON, "10:45"));
    await runJob("analyse", { db: w.db });
    const backlog = await w.db.query(`SELECT 1 FROM news_items WHERE status = 'NEW'`);
    expect(backlog.length).toBeGreaterThanOrEqual(2);
    expect(w.broker.orders).toHaveLength(0);
    await runJob("health", { db: w.db });
    expect(await dashboardsRender()).toBe(true);
    const alerts = await getAlerts(w.db);
    expect(alerts.items.map((a) => a.key)).toContain("analysis");
  });

  it("an invalid broker key: no orders attempted, dashboards render the last snapshot with a staleness flag, an alert is raised", async () => {
    const w = await makeWorld(et(MON, "10:00"));
    await runJob("reconcile", { db: w.db }); // last good snapshot at 10:00
    await stageNews(w);
    let submits = 0;
    const deny = () => Promise.reject(new BrokerError("unauthorized", 401, "OTHER"));
    for (const k of ["getAccount", "getPositions", "getClock", "getLatestQuote", "getAsset", "getOrderByClientId", "listOpenOrders", "getCalendar"] as const) {
      if (typeof (w.broker as unknown as Record<string, unknown>)[k] === "function") (w.broker as unknown as Record<string, () => Promise<never>>)[k] = deny;
    }
    w.broker.submitBracketBuy = () => {
      submits++;
      return deny();
    };
    setClock(et(MON, "10:30"));
    await runJob("trade-cycle", { db: w.db });
    await runJob("reconcile", { db: w.db });
    await runJob("health", { db: w.db });
    expect(submits).toBe(0);
    expect(await dashboardsRender()).toBe(true);
    const st = await getStatus(w.db);
    expect(st.stale).toBe(true);
    expect((await getSummary(w.db))?.equity).toBeGreaterThan(0);
    expect((await getAlerts(w.db)).items.map((a) => a.key)).toContain("broker");
  });

  it("an empty database: every dashboard query succeeds with empty results", async () => {
    setClock(et(MON, "10:00"));
    const db = await createTestDb();
    setDbForProcess(db);
    expect(await dashboardsRender()).toBe(true);
    expect(await getSummary(db)).toBeNull();
    expect(await getStream(db)).toEqual([]);
  });
});
