/**
 * The one end-to-end test the brief asks for:
 * seeded news -> scored -> gated -> sized -> fake broker order -> forced exit -> P&L -> trust updated -> report rendered.
 * Every step runs through the real job wrapper (lock, job_runs row, market check) against the fakes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setClock } from "@/lib/clock";
import { resetPorts } from "@/lib/container";
import { runJob } from "@/lib/jobs/registry";
import { et, makeWorld, type World } from "../helpers/world";

let w: World;
const MON = "2026-12-14";

beforeAll(async () => {
  w = await makeWorld(et(MON, "10:00"));
  w.broker.priceOverride.set("HLCN", 48.2);
  w.news.add("SEC EDGAR", {
    externalId: "0001900101-26-000777",
    headline: "Halcyon Therapeutics receives FDA approval for HLX-301 in adult patients; label broader than expected, $1.4bn peak sales",
    publishedAt: et(MON, "09:52"),
    cik: "0001900101",
    url: "https://www.sec.gov/Archives/edgar/data/1900101/000190010126000777.htm",
  });
}, 60_000);

afterAll(() => {
  setClock(null);
  resetPorts();
});

describe("end to end against the fakes", () => {
  let tradeId = "";

  it("ingests and resolves the filing to a validated symbol via CIK", async () => {
    const r = await runJob("news-poll", { db: w.db });
    expect(r.status).toBe("SUCCESS");
    const n = await w.db.query<{ symbols: string[]; resolution_method: string; status: string }>(`SELECT symbols, resolution_method, status FROM news_items`);
    expect(n).toHaveLength(1);
    expect(n[0]!.symbols).toEqual(["HLCN"]);
    expect(n[0]!.resolution_method).toBe("CIK");
  });

  it("classifies it (model proposes a classification only)", async () => {
    const r = await runJob("analyse", { db: w.db });
    expect(r.status).toBe("SUCCESS");
    const a = await w.db.query<{ event_type: string; direction: string; confidence: number }>(`SELECT event_type, direction, confidence FROM news_analysis`);
    expect(a[0]).toMatchObject({ event_type: "REGULATORY_APPROVAL", direction: "BULLISH" });
    const cost = await w.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM cost_ledger WHERE service = 'GEMINI'`);
    expect(cost[0]!.n).toBeGreaterThan(0);
  });

  it("scores, gates (17 rules), sizes, writes intent ahead and fills at the fake broker", async () => {
    setClock(et(MON, "10:05"));
    const r = await runJob("trade-cycle", { db: w.db });
    expect(r.status).toBe("SUCCESS");
    expect((r.detail as { traded: number }).traded).toBe(1);
    const c = await w.db.query<{ decision: string; score: number; gate_summary: { allowed: boolean; rule_results: unknown[] }; sizing: { qty: number; actualPct: number } }>(`SELECT decision, score, gate_summary, sizing FROM candidates`);
    expect(c[0]!.decision).toBe("TRADED");
    expect(c[0]!.gate_summary.allowed).toBe(true);
    expect(c[0]!.gate_summary.rule_results).toHaveLength(17);
    expect(c[0]!.sizing.actualPct).toBeLessThanOrEqual(0.095);
    const t = await w.db.query<{ id: string; status: string; qty: number; entry_price: number; news_id: string; thesis: string; client_order_id: string }>(
      `SELECT t.id, t.status, t.qty, t.entry_price, t.news_id, t.thesis, o.client_order_id FROM trades t JOIN orders o ON o.id = t.entry_order_id`,
    );
    expect(t[0]!.status).toBe("OPEN");
    expect(t[0]!.news_id).toBeTruthy();
    expect(t[0]!.thesis.length).toBeGreaterThan(20);
    expect(t[0]!.client_order_id).toMatch(/^nw-20261214-HLCN-[0-9a-f]{10}$/);
    tradeId = t[0]!.id;
    const pos = await w.broker.getPositions();
    expect(pos[0]!.symbol).toBe("HLCN");
    expect(pos[0]!.qty).toBe(t[0]!.qty);
    const risk = await w.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM risk_events WHERE trade_id = $1`, [tradeId]);
    expect(risk[0]!.n).toBe(17);
  });

  it("a re-run of the same cycle does not trade the same news twice", async () => {
    setClock(et(MON, "10:20"));
    const r = await runJob("trade-cycle", { db: w.db });
    expect((r.detail as { traded: number }).traded).toBe(0);
    expect(await w.broker.getPositions()).toHaveLength(1);
  });

  it("exits on the deadline (exchange calendar), books P&L and updates source trust", async () => {
    const t = (await w.db.query<{ planned_exit_date: string }>(`SELECT planned_exit_date FROM trades WHERE id = $1`, [tradeId]))[0]!;
    expect(t.planned_exit_date).toBe("2026-12-17"); // Mon + 3 trading days
    const before = (await w.db.query<{ alpha: number }>(`SELECT r.alpha FROM source_reliability r JOIN sources s ON s.id = r.source_id WHERE s.name = 'SEC EDGAR'`))[0]!.alpha;
    // Mid-hold sweeps do nothing.
    setClock(et("2026-12-16", "11:00"));
    w.broker.priceOverride.set("HLCN", 49.3);
    const mid = await runJob("exit-sweep", { db: w.db });
    expect((mid.detail as { exits: unknown[] }).exits).toHaveLength(0);
    // Pre-close on the planned exit date: forced DEADLINE exit.
    setClock(et("2026-12-17", "15:45"));
    const r = await runJob("exit-sweep", { db: w.db });
    expect((r.detail as { exits: { reason: string; result: string }[] }).exits).toEqual([{ symbol: "HLCN", reason: "DEADLINE", result: "FILLED" }]);
    const closed = (await w.db.query<{ status: string; exit_reason: string; realised_pnl_usd: number; realised_pnl_pct: number; outcome_label: string; holding_sessions: number }>(
      `SELECT status, exit_reason, realised_pnl_usd, realised_pnl_pct, outcome_label, holding_sessions FROM trades WHERE id = $1`, [tradeId],
    ))[0]!;
    expect(closed.status).toBe("CLOSED");
    expect(closed.exit_reason).toBe("DEADLINE");
    expect(closed.realised_pnl_pct).toBeGreaterThan(0.0025);
    expect(closed.outcome_label).toBe("WIN");
    expect(closed.holding_sessions).toBe(3);
    expect(await w.broker.getPositions()).toHaveLength(0);
    const h = await w.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM source_reliability_history WHERE trade_id = $1`, [tradeId]);
    expect(h[0]!.n).toBe(1);
    const after = (await w.db.query<{ alpha: number }>(`SELECT r.alpha FROM source_reliability r JOIN sources s ON s.id = r.source_id WHERE s.name = 'SEC EDGAR'`))[0]!.alpha;
    expect(after).toBeGreaterThan(before);
  });

  it("reconcile snapshots the book and finds no orphans or ghosts", async () => {
    const r = await runJob("reconcile", { db: w.db });
    const d = r.detail as { orphans: string[]; ghosts: string[]; snapshot: { positions: number } };
    expect(d.orphans).toEqual([]);
    expect(d.ghosts).toEqual([]);
    expect(d.snapshot.positions).toBe(0);
  });

  it("renders and sends the daily report once (idempotent)", async () => {
    setClock(et("2026-12-18", "08:45"));
    const r = await runJob("daily-report", { db: w.db });
    expect(r.status).toBe("SUCCESS");
    expect((r.detail as { sent: boolean; date: string })).toMatchObject({ sent: true, date: "2026-12-17" });
    expect(w.mailer.sent).toHaveLength(1);
    const msg = w.mailer.sent[0]!;
    expect(msg.subject).toContain("2026-12-17");
    expect(msg.text).toContain("HLCN");
    expect(msg.text).toContain("Largest holding");
    expect(msg.text).toContain("Not investment advice");
    const again = await runJob("daily-report", { db: w.db });
    expect((again.detail as { skipped: string }).skipped).toBe("ALREADY_SENT");
    expect(w.mailer.sent).toHaveLength(1);
  });

  it("every job run is recorded with a terminal status", async () => {
    const rows = await w.db.query<{ status: string }>(`SELECT status FROM job_runs`);
    expect(rows.length).toBeGreaterThanOrEqual(9);
    expect(rows.every((r) => r.status !== "RUNNING")).toBe(true);
  });
});
