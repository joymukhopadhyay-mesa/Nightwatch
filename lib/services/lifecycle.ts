/**
 * Position lifecycle (§22-24): system-owned exits, reconciliation against the broker (the broker is the source of truth
 * for positions and fills; Postgres is the source of truth for intent and reasons), outcome labelling and learning.
 */
import { holdingSessions, marketState, plannedExitDate } from "@/lib/broker/calendar";
import { decideExit, type ExitDecision, type ExitReason } from "@/lib/broker/exits";
import { now as clockNow } from "@/lib/clock";
import type { Db, Queryable } from "@/lib/db/client";
import { env } from "@/lib/env";
import { currentRunId, log } from "@/lib/log";
import { BrokerError, type BrokerOrder, type BrokerPort } from "@/lib/ports";
import { activePolicy, audit, loadCalendar, riskEvent } from "@/lib/services/state";
import { applyEntryOrder, mapOrderStatus, submitEntry } from "@/lib/services/trading";
import { labelOutcome, mean, outcomeWeight, realisedPnl, reward, shouldSuspend, thesisProvedOut, update } from "@/lib/trust/beta";
import { zonedDate, ET } from "@/lib/time";

interface TradeRow {
  id: string;
  symbol: string;
  status: string;
  sector: string | null;
  qty: number;
  entry_price: number | null;
  entry_at: string | null;
  planned_exit_date: string;
  created_at: string;
  source_ids: number[];
  policy_version: number;
  invalidation_condition: string | null;
  exit_reason: string | null;
  exit_order_id: string | null;
  exit_news_id: string | null;
  take_profit_price: number | null;
  stop_loss_price: number | null;
  client_order_id: string;
  entry_order_id: string | null;
}

const TRADE_SELECT = `SELECT t.id, t.symbol, t.status, t.sector, t.qty, t.entry_price, t.entry_at, t.planned_exit_date, t.created_at, t.source_ids, t.policy_version, t.invalidation_condition,
  t.exit_reason, t.exit_order_id, t.exit_news_id, t.take_profit_price, t.stop_loss_price, o.client_order_id, t.entry_order_id
  FROM trades t JOIN orders o ON o.id = t.entry_order_id`;

const iso = () => clockNow().toISOString();

// ------------------------------------------------------------------------------------------------ finalise + learn

/** Close a trade exactly once: P&L, label, reward, and one trust update per (trade, contributing source) (§17.3, §23). */
export async function finalizeTrade(db: Db, t: TradeRow, exitPrice: number, exitAt: Date, reason: ExitReason, exitOrderId: string | null): Promise<void> {
  const pol = await activePolicy(db);
  const cal = await loadCalendar(db);
  const entry = t.entry_price ?? exitPrice;
  const pnl = realisedPnl(entry, exitPrice, t.qty);
  const entryDate = zonedDate(new Date(t.entry_at ?? t.created_at), ET);
  const held = holdingSessions(cal, entryDate, zonedDate(exitAt, ET));
  const label = labelOutcome(pnl.pct, reason, held, pol.params.max_hold_trading_days);
  const rw = reward(pnl.pct, pol.params.take_profit_pct);
  await db.tx(async (q) => {
    const upd = await q.query<{ id: string }>(
      `UPDATE trades SET status = 'CLOSED', exit_price = $2, exit_at = $3, exit_reason = $4, exit_order_id = COALESCE($5, exit_order_id), realised_pnl_usd = $6, realised_pnl_pct = $7,
              holding_sessions = $8, outcome_label = $9, reward = $10, thesis_proved_out = $11 WHERE id = $1 AND status <> 'CLOSED' RETURNING id`,
      [t.id, exitPrice, exitAt.toISOString(), reason, exitOrderId, pnl.usd, pnl.pct, held, label, rw, thesisProvedOut(pnl.pct, reason)],
    );
    if (!upd.length) return; // already closed: replay-safe
    const w = outcomeWeight(label);
    for (const sid of t.source_ids) {
      const s = (await q.query<{ alpha: number; beta: number; observations: number }>(`SELECT alpha, beta, observations FROM source_reliability WHERE source_id = $1 FOR UPDATE`, [sid]))[0];
      if (!s) continue;
      const after = update(s, rw, w);
      const ins = await q.query(
        `INSERT INTO source_reliability_history (source_id, trade_id, reward, alpha_before, beta_before, alpha_after, beta_after, score_before, score_after, reason, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'TRADE_CLOSED',$10) ON CONFLICT DO NOTHING RETURNING id`,
        [sid, t.id, rw, s.alpha, s.beta, after.alpha, after.beta, mean(s), mean(after), iso()],
      );
      if (!ins.length) continue;
      await q.query(`UPDATE source_reliability SET alpha = $2, beta = $3, observations = observations + 1, last_updated = $4 WHERE source_id = $1`, [sid, after.alpha, after.beta, iso()]);
      if (shouldSuspend(after, s.observations + 1)) {
        await q.query(`UPDATE sources SET suspended_at = $2, suspend_reason = $3 WHERE id = $1 AND suspended_at IS NULL`, [sid, iso(), `Auto-suspended: trust ${mean(after).toFixed(3)} below 0.35 after ${s.observations + 1} observations (§17.5).`]);
        await audit(q, { actor: "SYSTEM", action: "SOURCE_SUSPENDED", entityType: "source", entityId: String(sid), after: { trust: mean(after) } });
      }
    }
    await audit(q, { actor: "SYSTEM", action: "TRADE_CLOSED", entityType: "trade", entityId: t.id, before: { status: t.status }, after: { status: "CLOSED", exit_reason: reason, pnl_usd: pnl.usd, pnl_pct: pnl.pct, outcome: label } });
  });
}

// ------------------------------------------------------------------------------------------------ exits

/** Cancel bracket legs, then sell. Exits ALWAYS cancel the attached legs first (they hold the shares). */
async function executeExit(db: Db, broker: BrokerPort, t: TradeRow, d: ExitDecision): Promise<"FILLED" | "SUBMITTED" | "FAILED"> {
  const positions = await broker.getPositions();
  const pos = positions.find((p) => p.symbol === t.symbol);
  if (!pos) return "FAILED"; // reconcile will discover how it closed
  const qty = d.sellValue === "ALL" ? pos.qty : Math.min(pos.qty, Math.ceil(d.sellValue / Math.max(0.01, pos.currentPrice)));
  const parent = await broker.getOrderByClientId(t.client_order_id);
  for (const leg of parent?.legs ?? []) if (["new", "accepted", "held"].includes(leg.status)) await broker.cancelOrder(leg.id);
  const cid = d.reason === "RISK_TRIM" ? `nw-trim-${t.id.slice(0, 8)}-${zonedDate(clockNow(), ET).replace(/-/g, "")}` : `nw-exit-${t.id}`;
  const o = await db.query<{ id: string }>(
    `INSERT INTO orders (trade_id, client_order_id, symbol, side, type, qty, order_class, status, raw_request, run_id, created_at) VALUES ($1,$2,$3,'sell','market',$4,'simple','PENDING_SUBMIT',$5,$6,$7)
     ON CONFLICT (client_order_id) DO UPDATE SET client_order_id = EXCLUDED.client_order_id RETURNING id`,
    [t.id, cid, t.symbol, qty, JSON.stringify({ reason: d.reason, detail: d.detail }), currentRunId(), iso()],
  );
  const orderId = o[0]!.id;
  if (d.reason !== "RISK_TRIM") await db.query(`UPDATE trades SET status = 'CLOSING', exit_reason = $2, exit_order_id = $3, exit_news_id = COALESCE($4, exit_news_id) WHERE id = $1`, [t.id, d.reason, orderId, d.triggerNewsId ?? null]);
  let order: BrokerOrder | null = null;
  try {
    order = await broker.submitMarketSell({ symbol: t.symbol, qty, clientOrderId: cid });
  } catch (err) {
    if (err instanceof BrokerError && ["TIMEOUT", "UNAVAILABLE", "DUPLICATE_CLIENT_ID"].includes(err.code)) order = await broker.getOrderByClientId(cid).catch(() => null);
    if (!order) {
      await db.query(`UPDATE orders SET reject_reason = $2 WHERE id = $1`, [orderId, err instanceof Error ? err.message : String(err)]);
      log.warn("exit.submit_failed", { trade: t.id, error: err instanceof Error ? err.message : String(err) });
      return "FAILED";
    }
  }
  const status = mapOrderStatus(order.status);
  await db.query(`UPDATE orders SET broker_order_id = $2, status = $3, filled_qty = $4, filled_avg_price = $5, submitted_at = $6, filled_at = $7 WHERE id = $1`, [orderId, order.id, status, order.filledQty, order.filledAvgPrice, order.submittedAt ?? iso(), order.filledAt]);
  if (d.reason === "RISK_TRIM") {
    await riskEvent(db, { rule: "RISK_TRIM", passed: true, computed: { sold_qty: qty, detail: d.detail }, symbol: t.symbol, tradeId: t.id });
    if (status === "FILLED") await db.query(`UPDATE trades SET qty = qty - $2 WHERE id = $1`, [t.id, qty]);
    return status === "FILLED" ? "FILLED" : "SUBMITTED";
  }
  if (status === "FILLED" && order.filledAvgPrice) {
    await finalizeTrade(db, { ...t, status: "CLOSING" }, order.filledAvgPrice, new Date(order.filledAt ?? iso()), d.reason, orderId);
    return "FILLED";
  }
  return "SUBMITTED";
}

export interface ExitSweepResult {
  checked: number;
  exits: { symbol: string; reason: string; result: string }[];
  skipped?: string;
}

export async function runExitSweep(db: Db, broker: BrokerPort | null, now: Date): Promise<ExitSweepResult> {
  if (!broker) return { checked: 0, exits: [], skipped: "BROKER_UNAVAILABLE" };
  const e = env();
  const cal = await loadCalendar(db);
  const ms = marketState(cal, now);
  const clock = await broker.getClock();
  const pol = await activePolicy(db);
  const account = await broker.getAccount();
  const positions = await broker.getPositions();
  const open = await db.query<TradeRow>(`${TRADE_SELECT} WHERE t.status = 'OPEN' ORDER BY t.entry_at`);
  const out: ExitSweepResult = { checked: open.length, exits: [] };
  for (const t of open) {
    const pos = positions.find((p) => p.symbol === t.symbol);
    const entryDate = zonedDate(new Date(t.entry_at ?? t.created_at), ET);
    const recomputed = plannedExitDate(cal, entryDate, pol.params.max_hold_trading_days, e.pilot.endDate);
    const contra = await db.query<{ news_id: string; direction: string; confidence: number; matches: boolean | null }>(
      `SELECT a.news_id, a.direction, a.confidence,
              (SELECT bool_or((r.computed->>'contradicts')::boolean AND (r.computed->>'confidence')::numeric >= 0.5) FROM risk_events r WHERE r.rule = 'THESIS_CHECK' AND r.trade_id = $2 AND r.computed->>'news_id' = a.news_id::text) AS matches
         FROM news_analysis a JOIN news_items n ON n.id = a.news_id
        WHERE $1 = ANY(n.symbols) AND a.direction = 'BEARISH' AND n.published_at >= $3`,
      [t.symbol, t.id, t.entry_at ?? t.created_at],
    );
    const d = decideExit({
      symbol: t.symbol, sector: t.sector ?? "Unknown", plannedExitDate: t.planned_exit_date, recomputedExitDate: recomputed, tradingDate: ms.tradingDate, pilotEndDate: e.pilot.endDate,
      minutesToClose: ms.minutesToClose, marketOpen: clock.isOpen && ms.isOpen, positionValue: pos?.marketValue ?? 0, equity: account.equity,
      contradicting: contra.map((c) => ({ newsId: c.news_id, direction: c.direction, confidence: c.confidence, matchesInvalidation: !!c.matches })),
      policy: pol.params,
    });
    if (!d) continue;
    const result = await executeExit(db, broker, t, d);
    out.exits.push({ symbol: t.symbol, reason: d.reason, result });
  }
  return out;
}

/** Admin flatten / END_OF_PILOT outside the sweep: close every open position now. */
export async function flattenAll(db: Db, broker: BrokerPort, reason: ExitReason = "END_OF_PILOT"): Promise<{ symbol: string; result: string }[]> {
  const open = await db.query<TradeRow>(`${TRADE_SELECT} WHERE t.status = 'OPEN'`);
  const out: { symbol: string; result: string }[] = [];
  for (const t of open) out.push({ symbol: t.symbol, result: await executeExit(db, broker, t, { reason, sellValue: "ALL", detail: "Operator flatten." }) });
  return out;
}

// ------------------------------------------------------------------------------------------------ reconcile

export interface ReconcileResult {
  pendingResolved: number;
  closedByBracket: number;
  closingResolved: number;
  orphans: string[];
  ghosts: string[];
  resubmitted: number;
  snapshot: { equity: number; cash: number; positions: number } | null;
  skipped?: string;
}

export async function runReconcile(db: Db, broker: BrokerPort | null, now: Date): Promise<ReconcileResult> {
  const out: ReconcileResult = { pendingResolved: 0, closedByBracket: 0, closingResolved: 0, orphans: [], ghosts: [], resubmitted: 0, snapshot: null };
  if (!broker) return { ...out, skipped: "BROKER_UNAVAILABLE" };
  const pol = await activePolicy(db);

  // 1. write-ahead intents whose submission outcome is unknown: look up by client_order_id; resubmit only if absent
  const pending = await db.query<TradeRow & { order_status: string; limit_price: number }>(`${TRADE_SELECT.replace("o.client_order_id,", "o.client_order_id, o.status AS order_status, o.limit_price,")} WHERE t.status = 'PENDING'`);
  for (const t of pending) {
    const order = await broker.getOrderByClientId(t.client_order_id).catch(() => null);
    if (order) {
      await applyEntryOrder(db, t.id, t.entry_order_id!, order);
      out.pendingResolved++;
    } else if (t.order_status === "PENDING_SUBMIT" && new Date(t.created_at).getTime() > now.getTime() - 30 * 60_000) {
      const ok = await submitEntry(db, broker, { tradeId: t.id, orderId: t.entry_order_id!, clientOrderId: t.client_order_id, symbol: t.symbol, qty: t.qty, limitPrice: t.limit_price, takeProfitPrice: t.take_profit_price!, stopLossPrice: t.stop_loss_price!, capEvalPct: pol.params.position_cap_eval_pct, cashFloorPct: pol.params.cash_floor_pct, existing: 0 });
      if (ok) out.resubmitted++;
    } else if (t.order_status === "PENDING_SUBMIT") {
      await db.query(`UPDATE orders SET status = 'EXPIRED', reject_reason = 'never confirmed by broker within 30 minutes' WHERE id = $1`, [t.entry_order_id]);
      await db.query(`UPDATE trades SET status = 'EXPIRED' WHERE id = $1`, [t.id]);
    }
  }

  // 2. open trades whose position is gone: a bracket leg filled, or it was closed outside the system
  const positions = await broker.getPositions();
  const held = new Set(positions.map((p) => p.symbol));
  const open = await db.query<TradeRow>(`${TRADE_SELECT} WHERE t.status IN ('OPEN','CLOSING')`);
  for (const t of open) {
    if (t.status === "CLOSING" && t.exit_order_id) {
      const ex = (await db.query<{ client_order_id: string }>(`SELECT client_order_id FROM orders WHERE id = $1`, [t.exit_order_id]))[0];
      const o = ex ? await broker.getOrderByClientId(ex.client_order_id).catch(() => null) : null;
      if (o && o.status === "filled" && o.filledAvgPrice) {
        await db.query(`UPDATE orders SET status = 'FILLED', filled_qty = $2, filled_avg_price = $3, filled_at = $4 WHERE id = $1`, [t.exit_order_id, o.filledQty, o.filledAvgPrice, o.filledAt]);
        await finalizeTrade(db, t, o.filledAvgPrice, new Date(o.filledAt ?? iso()), (t.exit_reason as ExitReason) ?? "CLOSED_EXTERNALLY", t.exit_order_id);
        out.closingResolved++;
        continue;
      }
    }
    if (held.has(t.symbol)) continue;
    const tp = await broker.getOrderByClientId(`${t.client_order_id}-tp`).catch(() => null);
    const sl = await broker.getOrderByClientId(`${t.client_order_id}-sl`).catch(() => null);
    const leg = [tp, sl].find((l) => l && l.status === "filled");
    if (leg && leg.filledAvgPrice) {
      const reason: ExitReason = leg === tp ? "TAKE_PROFIT" : "STOP_LOSS";
      const o = await db.query<{ id: string }>(
        `INSERT INTO orders (trade_id, client_order_id, broker_order_id, symbol, side, type, qty, limit_price, order_class, status, filled_qty, filled_avg_price, submitted_at, filled_at, raw_response, run_id, created_at)
         VALUES ($1,$2,$3,$4,'sell',$5,$6,$7,'bracket_leg','FILLED',$6,$8,$9,$10,$11,$12,$13) ON CONFLICT (client_order_id) DO UPDATE SET status = 'FILLED' RETURNING id`,
        [t.id, leg.clientOrderId, leg.id, t.symbol, leg.type, leg.filledQty || t.qty, leg.limitPrice, leg.filledAvgPrice, leg.submittedAt, leg.filledAt, JSON.stringify({ leg: reason }), currentRunId(), iso()],
      );
      await finalizeTrade(db, t, leg.filledAvgPrice, new Date(leg.filledAt ?? iso()), reason, o[0]!.id);
      out.closedByBracket++;
    } else {
      // Ghost: the system believes it holds a position the broker does not. Close the record; never invent a fill.
      const q = await broker.getLatestQuote(t.symbol).catch(() => null);
      out.ghosts.push(t.symbol);
      await riskEvent(db, { rule: "GHOST_POSITION", passed: false, computed: { trade_id: t.id, note: "No broker position and no filled leg; closed as CLOSED_EXTERNALLY at last price." }, symbol: t.symbol, tradeId: t.id });
      await finalizeTrade(db, t, q?.last ?? t.entry_price ?? 0, now, "CLOSED_EXTERNALLY", null);
    }
  }

  // 3. orphans: broker positions with no live trade -- flagged, never auto-adopted
  const live = new Set((await db.query<{ symbol: string }>(`SELECT symbol FROM trades WHERE status IN ('PENDING','OPEN','CLOSING')`)).map((r) => r.symbol));
  for (const p of positions) {
    if (live.has(p.symbol)) continue;
    out.orphans.push(p.symbol);
    await riskEvent(db, { rule: "ORPHAN_POSITION", passed: false, computed: { qty: p.qty, market_value: p.marketValue, note: "Broker position with no originating trade. Not adopted; operator review required." }, symbol: p.symbol });
  }

  out.snapshot = await takeSnapshot(db, broker, now);
  return out;
}

export async function takeSnapshot(db: Queryable, broker: BrokerPort, now: Date): Promise<{ equity: number; cash: number; positions: number }> {
  const e = env();
  const a = await broker.getAccount();
  const positions = await broker.getPositions();
  const spy = await broker.getLatestQuote("SPY").catch(() => null);
  const largest = positions.reduce((m, p) => Math.max(m, p.marketValue), 0);
  const ts = now.toISOString();
  const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
  await db.query(
    `INSERT INTO portfolio_snapshots (taken_at, equity, cash, long_market_value, buying_power, open_positions, deployed_pct, largest_position_pct, day_pnl_usd, cum_pnl_usd, benchmark_spy)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (taken_at) DO NOTHING`,
    [ts, a.equity, a.cash, a.longMarketValue, a.buyingPower, positions.length, r4(a.longMarketValue / a.equity), r4(largest / a.equity), Math.round((a.equity - a.lastEquity) * 100) / 100, Math.round((a.equity - e.pilot.initialCapital) * 100) / 100, spy?.last ?? null],
  );
  const trades = await db.query<{ id: string; symbol: string }>(`SELECT id, symbol FROM trades WHERE status IN ('OPEN','CLOSING')`);
  for (const p of positions) {
    await db.query(`INSERT INTO positions_snapshot (taken_at, symbol, qty, avg_entry, market_value, unrealised_pnl, pct_of_equity, trade_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
      ts, p.symbol, p.qty, p.avgEntryPrice, p.marketValue, p.unrealizedPl, r4(p.marketValue / a.equity), trades.find((t) => t.symbol === p.symbol)?.id ?? null,
    ]);
  }
  return { equity: a.equity, cash: a.cash, positions: positions.length };
}
