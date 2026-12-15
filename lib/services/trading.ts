/**
 * Trade cycle (§18-21): candidates -> preconditions -> score -> pacing -> rank -> size -> 17-rule gate -> write-ahead
 * intent -> idempotent submission. Every decision, including every rejection, is persisted with its reason.
 */
import { createHash } from "node:crypto";
import { marketState, pilotProgress, plannedExitDate } from "@/lib/broker/calendar";
import type { Db, Queryable } from "@/lib/db/client";
import { checkPreconditions, rankCandidates, scoreCandidate, type ScoreBreakdown } from "@/lib/decision/score";
import { pacing } from "@/lib/decision/pacing";
import { now as clockNow } from "@/lib/clock";
import { env } from "@/lib/env";
import { currentRunId, log } from "@/lib/log";
import { BrokerError, type BrokerOrder, type BrokerPort } from "@/lib/ports";
import { evaluate, type GateResult } from "@/lib/risk/gate";
import { sizePosition, verifyPostRounding } from "@/lib/risk/sizing";
import { activePolicy, audit, loadCalendar, riskEvent, setState, systemFlags } from "@/lib/services/state";
import { zonedDate, ET } from "@/lib/time";

/** Gate failures that may clear later in the session: re-evaluated next cycle instead of being final. */
const TRANSIENT = new Set(["MAX_CONCURRENT", "ENTRY_WINDOW", "NOT_HALTED", "CASH_FLOOR", "SECTOR_CAP_TRANSIENT"]);

export function clientOrderId(tradingDate: string, symbol: string, newsId: string, policyVersion: number): string {
  return `nw-${tradingDate.replace(/-/g, "")}-${symbol}-${createHash("sha1").update(`${newsId}|${symbol}|${policyVersion}`).digest("hex").slice(0, 10)}`;
}

export function mapOrderStatus(s: BrokerOrder["status"]): string {
  switch (s) {
    case "filled": return "FILLED";
    case "partially_filled": return "PARTIAL";
    case "canceled": case "done_for_day": return "CANCELED";
    case "rejected": return "REJECTED";
    case "expired": return "EXPIRED";
    default: return "SUBMITTED";
  }
}

interface Pool {
  analysis_id: string;
  news_id: string;
  symbol: string;
  event_type: string;
  direction: string;
  confidence: number;
  magnitude_band: string;
  materiality: number | null;
  is_company_specific: boolean | null;
  already_priced_in: boolean | null;
  rationale: string;
  invalidation_condition: string | null;
  published_at: string;
  url: string;
  source_id: number;
  resolution_conf: number | null;
}

export interface CycleResult {
  read: number;
  tickers: number;
  actionable: number;
  traded: number;
  deferred: number;
  rejectedByReason: Record<string, number>;
  tauEffective: number | null;
  skipped?: string;
}

export async function runTradeCycle(db: Db, broker: BrokerPort | null, now: Date): Promise<CycleResult> {
  const out: CycleResult = { read: 0, tickers: 0, actionable: 0, traded: 0, deferred: 0, rejectedByReason: {}, tauEffective: null };
  if (!broker) return { ...out, skipped: "BROKER_UNAVAILABLE" };
  const e = env();
  const cal = await loadCalendar(db);
  const ms = marketState(cal, now);
  const date = ms.tradingDate;
  const pol = await activePolicy(db);
  const p = pol.params;
  const flags = await systemFlags(db);

  // funnel context: what the feeds delivered since the previous cycle
  const funnel = (await db.query<{ read: number; tickers: number }>(`SELECT count(*)::int AS read, count(*) FILTER (WHERE cardinality(symbols) > 0)::int AS tickers FROM news_items WHERE ingested_at > $1`, [new Date(now.getTime() - 15 * 60_000).toISOString()]))[0];
  out.read = funnel?.read ?? 0;
  out.tickers = funnel?.tickers ?? 0;

  let account = await broker.getAccount();
  // Circuit breaker (§19, RG-12): a session loss beyond the limit halts entries for the rest of the session.
  const sessionPl = (account.equity - account.lastEquity) / account.lastEquity;
  if (sessionPl <= -p.daily_drawdown_limit_pct && !flags.entriesHaltedUntil && ms.session) {
    await setState(db, "entries_halted_until", ms.session.closeAt.toISOString());
    await riskEvent(db, { rule: "CIRCUIT_BREAKER_TRIPPED", passed: false, computed: { session_pl_pct: sessionPl, limit: -p.daily_drawdown_limit_pct, halted_until: ms.session.closeAt.toISOString() }, policyVersion: pol.version });
    await audit(db, { actor: "SYSTEM", action: "CIRCUIT_BREAKER_TRIPPED", after: { session_pl_pct: sessionPl } });
    flags.entriesHaltedUntil = ms.session.closeAt;
  }

  const pool = await db.query<Pool>(
    `SELECT a.id AS analysis_id, n.id AS news_id, COALESCE(a.primary_symbol, n.symbols[1]) AS symbol, a.event_type, a.direction, a.confidence, a.magnitude_band, a.materiality,
            a.is_company_specific, a.already_priced_in, a.rationale, a.invalidation_condition, n.published_at, n.url, n.source_id, n.resolution_conf
       FROM news_analysis a JOIN news_items n ON n.id = a.news_id
      WHERE n.status = 'ANALYSED' AND n.duplicate_of IS NULL AND cardinality(n.symbols) > 0 AND a.event_type <> 'MACRO_RELEASE'
        AND n.published_at >= $1
        AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.news_id = n.id AND c.decision IN ('TRADED','REJECTED'))
      ORDER BY n.published_at`,
    [new Date(now.getTime() - p.freshness_horizon_minutes * 60_000 - 3600_000).toISOString()],
  );
  out.actionable = pool.length;
  if (!pool.length) return out;

  const tradesOpened = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM trades WHERE status NOT IN ('REJECTED','EXPIRED') AND created_at::date >= $1::date`, [e.pilot.startDate]))[0]?.n ?? 0;
  const progress = pilotProgress(cal, e.pilot.startDate, e.pilot.endDate, date);
  const pace = pacing({ tradesOpened, entrySessionsElapsed: progress.entrySessionsElapsed, entrySessionsTotal: progress.entrySessionsTotal }, p);
  out.tauEffective = pace.tauEffective;

  const trustRows = await db.query<{ source_id: number; score: number; name: string }>(`SELECT r.source_id, r.score, s.name FROM source_reliability r JOIN sources s ON s.id = r.source_id`);
  const trust = new Map(trustRows.map((r) => [r.source_id, r]));
  const assets = new Map((await db.query<{ symbol: string; name: string; sector: string; exchange: string; tradable: boolean; leveraged_or_inverse: boolean; avg_volume_20d: number | null; last_price: number | null }>(`SELECT symbol, name, sector, exchange, tradable, leveraged_or_inverse, avg_volume_20d, last_price FROM assets`)).map((a) => [a.symbol, a]));

  const record = async (q: Queryable, c: Pool, decision: "TRADED" | "REJECTED" | "DEFERRED", reason: string | null, extra: { score?: number | null; breakdown?: unknown; gate?: unknown; sizing?: unknown } = {}): Promise<string> => {
    const r = await q.query<{ id: string }>(
      `INSERT INTO candidates (news_id, analysis_id, symbol, score, score_breakdown, decision, reject_reason, gate_summary, sizing, policy_version, run_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [c.news_id, c.analysis_id, c.symbol, extra.score ?? null, extra.breakdown ? JSON.stringify(extra.breakdown) : null, decision, reason, extra.gate ? JSON.stringify(extra.gate) : null, extra.sizing ? JSON.stringify(extra.sizing) : null, pol.version, currentRunId(), now.toISOString()],
    );
    if (decision !== "TRADED" && reason) out.rejectedByReason[reason] = (out.rejectedByReason[reason] ?? 0) + 1;
    if (decision === "DEFERRED") out.deferred++;
    return r[0]!.id;
  };

  // 1-3: preconditions, score, threshold
  const scored: (Pool & { score: number; breakdown: ScoreBreakdown & Record<string, unknown>; ageMinutes: number; id: string; contributors: number[] })[] = [];
  const thesesThisCycle = new Map<string, number>();
  for (const c of pool) {
    const ageMinutes = Math.max(0, (now.getTime() - new Date(c.published_at).getTime()) / 60000);
    const asset = assets.get(c.symbol);
    const pre = checkPreconditions(c, ageMinutes, p, { isBroadEtf: asset?.sector === "Broad Market ETF" && !asset.leveraged_or_inverse });
    if (pre.length) {
      await record(db, c, "REJECTED", pre[0]!, { breakdown: { preconditions_failed: pre } });
      continue;
    }
    const dupSources = await db.query<{ source_id: number }>(`SELECT DISTINCT source_id FROM news_items WHERE duplicate_of = $1`, [c.news_id]);
    const contributors = [...new Set([c.source_id, ...dupSources.map((d) => d.source_id)])];
    const key = `${c.symbol}|${c.event_type}`;
    const prior = ((await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM candidates c JOIN news_analysis a ON a.id = c.analysis_id WHERE c.symbol = $1 AND a.event_type = $2 AND c.decision = 'TRADED' AND c.created_at >= $3`,
      [c.symbol, c.event_type, new Date(now.getTime() - p.dedupe_window_hours * 3600_000).toISOString()],
    ))[0]?.n ?? 0) + (thesesThisCycle.get(key) ?? 0);
    thesesThisCycle.set(key, (thesesThisCycle.get(key) ?? 0) + 1);
    const sb = scoreCandidate({
      analysis: c, ageMinutes, sourceTrust: contributors.map((s) => trust.get(s)?.score ?? 0), priorTheses: prior,
      liquidity: { lastPrice: asset?.last_price ?? null, avgVolume20d: asset?.avg_volume_20d ?? null, spreadBps: null, resolutionConf: c.resolution_conf },
    }, p.score_weights);
    const breakdown = { ...sb, tau_effective: pace.tauEffective, pacing: pace, source_trust: Object.fromEntries(contributors.map((s) => [trust.get(s)?.name ?? String(s), trust.get(s)?.score ?? 0])) };
    if (sb.score < pace.tauEffective) {
      await record(db, c, "REJECTED", "BELOW_THRESHOLD", { score: sb.score, breakdown });
      continue;
    }
    scored.push({ ...c, score: sb.score, breakdown, ageMinutes, id: c.news_id, contributors });
  }

  // 4-7: rank, then size and gate each against the CURRENT account (each fill changes cash and exposure)
  let tradesToday = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM trades WHERE status NOT IN ('REJECTED','EXPIRED') AND (created_at AT TIME ZONE 'America/New_York')::date = $1::date`, [date]))[0]?.n ?? 0;
  for (const c of rankCandidates(scored)) {
    if (tradesToday >= p.max_trades_per_day) {
      await record(db, c, "DEFERRED", "DAILY_TRADE_LIMIT", { score: c.score, breakdown: c.breakdown });
      continue;
    }
    account = await broker.getAccount();
    const positions = await broker.getPositions();
    const live = (await db.query<{ symbol: string }>(`SELECT symbol FROM trades WHERE status IN ('PENDING','OPEN','CLOSING')`)).map((r) => r.symbol);
    const asset = assets.get(c.symbol);
    const [info, quote, vol] = await Promise.all([broker.getAsset(c.symbol), broker.getLatestQuote(c.symbol), asset?.avg_volume_20d != null ? Promise.resolve(asset.avg_volume_20d) : broker.getAvgDailyVolume(c.symbol, 20)]);
    const last = quote?.last ?? quote?.ask ?? null;
    const spreadBps = quote?.bid && quote?.ask && quote.bid > 0 ? Math.round(((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2)) * 10_000 * 10) / 10 : null;
    const sector = asset?.sector ?? "Unknown";
    const sectorOf = (s: string) => assets.get(s)?.sector ?? "Unknown";
    const existing = positions.filter((x) => x.symbol === c.symbol).reduce((s, x) => s + x.marketValue, 0);
    const sectorValue = positions.filter((x) => sectorOf(x.symbol) === sector).reduce((s, x) => s + x.marketValue, 0);
    const sizing = last ? sizePosition({ score: c.score, tauEffective: pace.tauEffective, equity: account.equity, cash: account.cash, buyingPower: account.buyingPower, existingPositionValue: existing, sectorValue, lastPrice: last, ask: quote?.ask ?? null, policy: p }) : null;
    const sizingJson = sizing ? { ...sizing, equity: account.equity, cash: account.cash, last_price: last, ask: quote?.ask ?? null } : { ok: false, reason: "NO_QUOTE" };
    const session = ms.session;
    const gate: GateResult = evaluate({
      candidate: { newsId: c.news_id, analysisId: c.analysis_id, thesis: c.rationale, symbol: c.symbol, sector },
      order: { qty: sizing?.qty ?? 0, limitPrice: sizing?.limitPrice ?? 0, notional: sizing?.actualNotional ?? 0 },
      account: { equity: account.equity, cash: account.cash, buyingPower: account.buyingPower, equityAtSessionOpen: account.lastEquity, initialCapital: e.pilot.initialCapital },
      positions: positions.map((x) => ({ symbol: x.symbol, marketValue: x.marketValue, sector: sectorOf(x.symbol) })),
      liveSymbols: live,
      asset: {
        exists: !!info, tradable: !!info?.tradable && (asset?.tradable ?? true), status: info?.status ?? "unknown", exchange: info?.exchange ?? asset?.exchange ?? "UNKNOWN", isOtc: (info?.exchange ?? "").toUpperCase() === "OTC",
        leveragedOrInverse: asset?.leveraged_or_inverse ?? false, lastPrice: last, avgVolume20d: vol, spreadBps, quoteAvailable: !!quote && last !== null, halted: false,
      },
      policy: p, policyVersion: pol.version,
      clock: { now, isOpen: ms.isOpen, sessionOpen: session?.openAt ?? null, sessionClose: session?.closeAt ?? null, tradingDate: date, pilotStartDate: e.pilot.startDate, pilotEndDate: e.pilot.endDate },
      system: { tradingEnabled: flags.tradingEnabled, entriesHaltedUntil: flags.entriesHaltedUntil },
    });
    const gateJson = { allowed: gate.allowed, failed: gate.failed, binding: gate.binding, rule_results: gate.rule_results, computed_values: gate.computed_values };

    if (!gate.allowed || !sizing?.ok) {
      const reason = gate.failed[0] ?? sizing?.reason ?? "SIZING";
      const decision = TRANSIENT.has(reason) ? "DEFERRED" : "REJECTED";
      const cid = await record(db, c, decision, reason, { score: c.score, breakdown: c.breakdown, gate: gateJson, sizing: sizingJson });
      for (const rr of gate.rule_results) await riskEvent(db, { rule: rr.rule, passed: rr.passed, computed: { name: rr.name, utilisation: rr.utilisation ?? null, note: rr.note ?? null, ...rr.computed }, symbol: c.symbol, candidateId: cid, policyVersion: pol.version });
      continue;
    }

    // 8: write-ahead intent -- candidate, PENDING trade and PENDING_SUBMIT order land atomically BEFORE the broker call
    const cid = clientOrderId(date, c.symbol, c.news_id, pol.version);
    const planned = plannedExitDate(cal, date, p.max_hold_trading_days, e.pilot.endDate);
    const ids = await db.tx(async (q) => {
      const candidateId = await record(q, c, "TRADED", null, { score: c.score, breakdown: c.breakdown, gate: gateJson, sizing: sizingJson });
      const trustAtEntry = Object.fromEntries(c.contributors.map((s) => [trust.get(s)?.name ?? String(s), trust.get(s)?.score ?? 0]));
      const t = await q.query<{ id: string }>(
        `INSERT INTO trades (symbol, status, news_id, analysis_id, candidate_id, source_ids, thesis, news_url, invalidation_condition, sector, score_at_entry, score_breakdown, source_trust_at_entry, policy_version, qty, equity_at_entry, take_profit_price, stop_loss_price, planned_exit_date, run_id, created_at)
         VALUES ($1,'PENDING',$2,$3,$4,$5::int[],$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [c.symbol, c.news_id, c.analysis_id, candidateId, `{${c.contributors.join(",")}}`, c.rationale, c.url, c.invalidation_condition, sector, c.score, JSON.stringify(c.breakdown), JSON.stringify(trustAtEntry), pol.version, sizing.qty, account.equity, sizing.takeProfitPrice, sizing.stopLossPrice, planned, currentRunId(), now.toISOString()],
      );
      const tradeId = t[0]!.id;
      const req = { symbol: c.symbol, qty: sizing.qty, limitPrice: sizing.limitPrice, takeProfitPrice: sizing.takeProfitPrice, stopLossPrice: sizing.stopLossPrice, clientOrderId: cid };
      const o = await q.query<{ id: string }>(
        `INSERT INTO orders (trade_id, client_order_id, symbol, side, type, qty, limit_price, order_class, status, raw_request, policy_version, run_id, created_at) VALUES ($1,$2,$3,'buy','limit',$4,$5,'bracket','PENDING_SUBMIT',$6,$7,$8,$9) RETURNING id`,
        [tradeId, cid, c.symbol, sizing.qty, sizing.limitPrice, JSON.stringify({ ...req, time_in_force: "day", order_class: "bracket" }), pol.version, currentRunId(), now.toISOString()],
      );
      await q.query(`UPDATE trades SET entry_order_id = $2 WHERE id = $1`, [tradeId, o[0]!.id]);
      for (const rr of gate.rule_results) {
        await q.query(`INSERT INTO risk_events (candidate_id, trade_id, symbol, rule, passed, breach, computed, policy_version, run_id, created_at) VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8,$9)`, [candidateId, tradeId, c.symbol, rr.rule, rr.passed, JSON.stringify({ name: rr.name, utilisation: rr.utilisation ?? null, note: rr.note ?? null, ...rr.computed }), pol.version, currentRunId(), now.toISOString()]);
      }
      return { tradeId, orderId: o[0]!.id };
    });
    tradesToday++;
    const ok = await submitEntry(db, broker, { tradeId: ids.tradeId, orderId: ids.orderId, clientOrderId: cid, symbol: c.symbol, qty: sizing.qty, limitPrice: sizing.limitPrice, takeProfitPrice: sizing.takeProfitPrice, stopLossPrice: sizing.stopLossPrice, capEvalPct: p.position_cap_eval_pct, cashFloorPct: p.cash_floor_pct, existing });
    if (ok) out.traded++;
  }
  return out;
}

/** 9: submission. Idempotent by client_order_id: a timeout is resolved by looking the order up, never by resubmitting blind. */
export async function submitEntry(db: Db, broker: BrokerPort, o: { tradeId: string; orderId: string; clientOrderId: string; symbol: string; qty: number; limitPrice: number; takeProfitPrice: number; stopLossPrice: number; capEvalPct: number; cashFloorPct: number; existing: number }): Promise<boolean> {
  if (env().dryRun) {
    await db.query(`UPDATE orders SET status = 'SIMULATED', submitted_at = $2 WHERE id = $1`, [o.orderId, clockNow().toISOString()]);
    await db.query(`UPDATE trades SET status = 'EXPIRED' WHERE id = $1`, [o.tradeId]);
    await audit(db, { actor: "SYSTEM", action: "ORDER_SIMULATED", entityType: "trade", entityId: o.tradeId, after: { reason: "DRY_RUN" } });
    return false;
  }
  // Defence in depth: re-verify the money rules against a fresh account immediately before submission (§20.1 step 4).
  const acct = await broker.getAccount();
  const v = verifyPostRounding(o.qty, o.limitPrice, { equity: acct.equity, cash: acct.cash, existingPositionValue: o.existing, capEvalPct: o.capEvalPct, cashFloorPct: o.cashFloorPct });
  if (!v.ok) {
    await db.query(`UPDATE orders SET status = 'REJECTED', reject_reason = $2 WHERE id = $1`, [o.orderId, `pre-submit re-verification: ${v.reason}`]);
    await db.query(`UPDATE trades SET status = 'REJECTED' WHERE id = $1`, [o.tradeId]);
    await riskEvent(db, { rule: "PRE_SUBMIT_REVERIFY", passed: false, computed: { reason: v.reason }, symbol: o.symbol, tradeId: o.tradeId });
    return false;
  }
  let order: BrokerOrder | null = null;
  try {
    order = await broker.submitBracketBuy({ symbol: o.symbol, qty: o.qty, limitPrice: o.limitPrice, takeProfitPrice: o.takeProfitPrice, stopLossPrice: o.stopLossPrice, clientOrderId: o.clientOrderId });
  } catch (err) {
    if (err instanceof BrokerError && (err.code === "TIMEOUT" || err.code === "UNAVAILABLE" || err.code === "DUPLICATE_CLIENT_ID")) {
      order = await broker.getOrderByClientId(o.clientOrderId).catch(() => null);
      if (!order) {
        log.warn("order.unresolved", { client_order_id: o.clientOrderId, code: err.code });
        return false; // stays PENDING_SUBMIT; reconcile retries with the same client_order_id
      }
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      await db.query(`UPDATE orders SET status = 'REJECTED', reject_reason = $2, raw_response = $3 WHERE id = $1`, [o.orderId, msg, JSON.stringify({ error: msg })]);
      await db.query(`UPDATE trades SET status = 'REJECTED' WHERE id = $1`, [o.tradeId]);
      await riskEvent(db, { rule: "BROKER_REJECTED", passed: false, computed: { message: msg }, symbol: o.symbol, tradeId: o.tradeId });
      return false;
    }
  }
  await applyEntryOrder(db, o.tradeId, o.orderId, order);
  return true;
}

export async function applyEntryOrder(q: Queryable, tradeId: string, orderId: string, order: BrokerOrder): Promise<void> {
  const status = mapOrderStatus(order.status);
  await q.query(`UPDATE orders SET broker_order_id = $2, status = $3, filled_qty = $4, filled_avg_price = $5, submitted_at = COALESCE($6::timestamptz, $9::timestamptz), filled_at = $7, raw_response = $8 WHERE id = $1`, [
    orderId, order.id, status, order.filledQty, order.filledAvgPrice, order.submittedAt, order.filledAt, JSON.stringify({ id: order.id, status: order.status, legs: order.legs.map((l) => ({ id: l.id, type: l.type, status: l.status })) }), clockNow().toISOString(),
  ]);
  if (status === "FILLED" && order.filledAvgPrice) {
    await q.query(`UPDATE trades SET status = 'OPEN', entry_price = $2, entry_at = $3, entry_notional = $4, qty = $5 WHERE id = $1 AND status = 'PENDING'`, [tradeId, order.filledAvgPrice, order.filledAt ?? clockNow().toISOString(), Math.round(order.filledAvgPrice * order.filledQty * 100) / 100, order.filledQty]);
    await audit(q, { actor: "SYSTEM", action: "TRADE_OPENED", entityType: "trade", entityId: tradeId, after: { price: order.filledAvgPrice, qty: order.filledQty } });
  } else if (status === "REJECTED" || status === "CANCELED" || status === "EXPIRED") {
    await q.query(`UPDATE trades SET status = $2 WHERE id = $1 AND status = 'PENDING'`, [tradeId, status === "EXPIRED" || status === "CANCELED" ? "EXPIRED" : "REJECTED"]);
  }
}

export { zonedDate, ET };
