/**
 * Read models for the dashboards. Postgres only: no dashboard route ever calls the broker or the model.
 * Every query is wrapped by `safe()` at the call site so one failing panel never takes a page down.
 */
import { marketState, pilotProgress } from "@/lib/broker/calendar";
import { now as clockNow } from "@/lib/clock";
import { getDb, type Db } from "@/lib/db/client";
import { env } from "@/lib/env";
import { readableLink } from "@/lib/sources/links";
import { activePolicy, loadCalendar, parseJson } from "@/lib/services/state";
import { toDate, zonedDate, ET } from "@/lib/time";

export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export async function safe<T>(fn: (db: Db) => Promise<T>): Promise<Result<T>> {
  try {
    const db = await getDb();
    return { ok: true, data: await fn(db) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const STALE_MINUTES = 20;

// ------------------------------------------------------------------------------------------------ status

export interface Status {
  now: Date;
  marketOpen: boolean;
  tradingDate: string;
  nextOpen: Date | null;
  minutesToClose: number | null;
  lastSnapshotAt: Date | null;
  stale: boolean;
  tradingEnabled: boolean;
  killReason: string | null;
  haltedUntil: Date | null;
  dataOrigin: string | null;
  lastCycle: { at: Date; status: string; traded: number } | null;
  pilot: { day: number; days: number; start: string; end: string; finished: boolean; notStarted: boolean };
  policyVersion: number;
}

export async function getStatus(db: Db): Promise<Status> {
  const e = env();
  const now = clockNow();
  const cal = await loadCalendar(db);
  const ms = marketState(cal, now);
  const snap = (await db.query<{ taken_at: string }>(`SELECT taken_at FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0];
  const st = new Map((await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM system_state`)).map((r) => [r.key, r.value]));
  const cyc = (await db.query<{ started_at: string; status: string; detail: unknown }>(`SELECT started_at, status, detail FROM job_runs WHERE job = 'trade-cycle' AND status IN ('SUCCESS','PARTIAL') ORDER BY started_at DESC LIMIT 1`))[0];
  const prog = pilotProgress(cal, e.pilot.startDate, e.pilot.endDate, ms.tradingDate);
  const pol = await activePolicy(db);
  const lastSnapshotAt = snap ? toDate(snap.taken_at) : null;
  const halted = st.get("entries_halted_until");
  const detail = cyc ? parseJson<{ funnel?: { traded?: number }; traded?: number }>(cyc.detail) : null;
  return {
    now,
    marketOpen: ms.isOpen,
    tradingDate: ms.tradingDate,
    nextOpen: ms.nextOpen,
    minutesToClose: ms.minutesToClose,
    lastSnapshotAt,
    stale: !lastSnapshotAt || now.getTime() - lastSnapshotAt.getTime() > STALE_MINUTES * 60_000,
    tradingEnabled: st.get("trading_enabled") !== false && pol.params.trading_enabled !== false,
    killReason: (st.get("kill_switch_reason") as string | null) ?? null,
    haltedUntil: typeof halted === "string" && new Date(halted) > now ? new Date(halted) : null,
    dataOrigin: (st.get("data_origin") as string | null) ?? null,
    lastCycle: cyc ? { at: toDate(cyc.started_at), status: cyc.status, traded: detail?.funnel?.traded ?? detail?.traded ?? 0 } : null,
    pilot: {
      day: prog.sessionIndex,
      days: prog.totalSessions,
      start: e.pilot.startDate,
      end: e.pilot.endDate,
      finished: ms.tradingDate > e.pilot.endDate,
      notStarted: ms.tradingDate < e.pilot.startDate,
    },
    policyVersion: pol.version,
  };
}

// ------------------------------------------------------------------------------------------------ summary

export interface Summary {
  equity: number;
  initial: number;
  cumReturn: number;
  dayPnl: number;
  cash: number;
  cashPct: number;
  largest: { symbol: string; pct: number } | null;
  capPct: number;
  floorPct: number;
  openPositions: number;
  trades: { total: number; closed: number; wins: number; losses: number; flats: number; today: number; target: number };
  realised: number;
  series: { t: Date; equity: number; spy: number | null }[];
  spyReturn: number | null;
  positions: { symbol: string; name: string; qty: number; value: number; pct: number; pnl: number; plannedExit: string | null; event: string | null }[];
  takenAt: Date | null;
}

export async function getSummary(db: Db): Promise<Summary | null> {
  const e = env();
  const snap = (await db.query<{ taken_at: string; equity: number; cash: number; day_pnl_usd: number; largest_position_pct: number; open_positions: number }>(
    `SELECT taken_at, equity, cash, day_pnl_usd, largest_position_pct, open_positions FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`,
  ))[0];
  if (!snap) return null;
  const series = (await db.query<{ taken_at: string; equity: number; benchmark_spy: number | null }>(`SELECT taken_at, equity, benchmark_spy FROM portfolio_snapshots ORDER BY taken_at`)).map((r) => ({
    t: toDate(r.taken_at),
    equity: r.equity,
    spy: r.benchmark_spy,
  }));
  const positions = await db.query<{ symbol: string; name: string | null; qty: number; market_value: number; pct_of_equity: number; unrealised_pnl: number; planned_exit_date: string | null; event_type: string | null }>(
    `SELECT p.symbol, a.name, p.qty, p.market_value, p.pct_of_equity, p.unrealised_pnl, t.planned_exit_date, na.event_type
       FROM positions_snapshot p LEFT JOIN assets a ON a.symbol = p.symbol LEFT JOIN trades t ON t.id = p.trade_id LEFT JOIN news_analysis na ON na.id = t.analysis_id
      WHERE p.taken_at = (SELECT max(taken_at) FROM positions_snapshot) ORDER BY p.market_value DESC`,
  );
  const latestPosAt = (await db.query<{ t: string | null }>(`SELECT max(taken_at) AS t FROM positions_snapshot`))[0]?.t;
  const livePositions = latestPosAt && toDate(latestPosAt).getTime() === toDate(snap.taken_at).getTime() ? positions : snap.open_positions === 0 ? [] : positions;
  const today = zonedDate(clockNow(), ET);
  const t = (await db.query<{ total: number; closed: number; wins: number; losses: number; flats: number; today: number; realised: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = 'CLOSED')::int AS closed,
            count(*) FILTER (WHERE outcome_label = 'WIN')::int AS wins,
            count(*) FILTER (WHERE outcome_label = 'LOSS')::int AS losses,
            count(*) FILTER (WHERE outcome_label IN ('FLAT','UNRESOLVED'))::int AS flats,
            count(*) FILTER (WHERE (entry_at AT TIME ZONE 'America/New_York')::date = $1::date)::int AS today,
            COALESCE(sum(realised_pnl_usd), 0)::float AS realised
       FROM trades WHERE status NOT IN ('REJECTED','EXPIRED')`,
    [today],
  ))[0]!;
  const pol = await activePolicy(db);
  const firstSpy = series.find((s) => s.spy !== null)?.spy ?? null;
  const lastSpy = [...series].reverse().find((s) => s.spy !== null)?.spy ?? null;
  const top = livePositions[0];
  return {
    equity: snap.equity,
    initial: e.pilot.initialCapital,
    cumReturn: (snap.equity - e.pilot.initialCapital) / e.pilot.initialCapital,
    dayPnl: snap.day_pnl_usd,
    cash: snap.cash,
    cashPct: snap.cash / snap.equity,
    largest: top ? { symbol: top.symbol, pct: top.pct_of_equity } : null,
    capPct: pol.params.max_position_pct,
    floorPct: pol.params.cash_floor_pct,
    openPositions: livePositions.length,
    trades: { ...t, target: pol.params.min_trades_target },
    realised: t.realised,
    series,
    spyReturn: firstSpy && lastSpy ? (lastSpy - firstSpy) / firstSpy : null,
    positions: livePositions.map((p) => ({ symbol: p.symbol, name: p.name ?? p.symbol, qty: p.qty, value: p.market_value, pct: p.pct_of_equity, pnl: p.unrealised_pnl, plannedExit: p.planned_exit_date, event: p.event_type })),
    takenAt: toDate(snap.taken_at),
  };
}

// ------------------------------------------------------------------------------------------------ decision stream

export type StreamKind = "cycle" | "classified" | "traded" | "rejected" | "exited" | "directive" | "policy" | "risk";

export interface StreamEntry {
  id: string;
  at: Date;
  kind: StreamKind;
  line: string;
  detail: Record<string, unknown>;
  tradeId?: string;
  emphasis?: boolean;
}

const pct1 = (x: number) => `${(x * 100).toFixed(1)}%`;
const money = (x: number) => `$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function getStream(db: Db, opts: { limit?: number } = {}): Promise<StreamEntry[]> {
  const out: StreamEntry[] = [];
  const now = clockNow();

  const cycles = await db.query<{ id: string; started_at: string; status: string; detail: unknown }>(
    `SELECT id, started_at, status, detail FROM job_runs WHERE job = 'trade-cycle' AND status IN ('SUCCESS','PARTIAL','FAILED') ORDER BY started_at DESC LIMIT 400`,
  );
  for (const c of cycles) {
    const d = parseJson<{ funnel?: { read: number; tickers: number; actionable: number; traded: number }; read?: number; tickers?: number; actionable?: number; traded?: number; rejected_by_reason?: Record<string, number>; rejectedByReason?: Record<string, number>; tau_effective?: number | null; tauEffective?: number | null }>(c.detail) ?? {};
    const f = d.funnel ?? { read: d.read ?? 0, tickers: d.tickers ?? 0, actionable: d.actionable ?? 0, traded: d.traded ?? 0 };
    if (c.status === "FAILED") {
      out.push({ id: `cyc-${c.id}`, at: toDate(c.started_at), kind: "risk", line: "Trade cycle failed; no orders were placed. It retries on the next slot.", detail: {} });
      continue;
    }
    out.push({
      id: `cyc-${c.id}`,
      at: toDate(c.started_at),
      kind: "cycle",
      line: `${f.read} read → ${f.tickers} tickers → ${f.actionable} actionable → ${f.traded} traded`,
      detail: { funnel: f, rejected: d.rejected_by_reason ?? d.rejectedByReason ?? {}, tau: d.tau_effective ?? d.tauEffective ?? null },
      emphasis: f.traded > 0,
    });
  }

  const analyses = await db.query<{ id: string; created_at: string; event_type: string; direction: string; confidence: number; primary_symbol: string | null; headline: string; source: string; rationale: string; url: string; external_id: string | null }>(
    `SELECT a.id, a.created_at, a.event_type, a.direction, a.confidence, a.primary_symbol, n.headline, s.name AS source, a.rationale, n.url, n.external_id
       FROM news_analysis a JOIN news_items n ON n.id = a.news_id JOIN sources s ON s.id = n.source_id
      WHERE a.direction IN ('BULLISH','BEARISH') AND a.event_type <> 'MACRO_RELEASE' ORDER BY a.created_at DESC LIMIT 300`,
  );
  for (const a of analyses) {
    out.push({
      id: `cls-${a.id}`,
      at: toDate(a.created_at),
      kind: "classified",
      line: `${a.primary_symbol ?? "?"}: ${a.event_type.toLowerCase().replace(/_/g, " ")}, ${a.direction.toLowerCase()}, ${Math.round(a.confidence * 100)}% confidence (${a.source})`,
      detail: { headline: a.headline, rationale: a.rationale, url: readableLink(a.url, a.external_id) },
    });
  }

  const cands = await db.query<{ id: string; created_at: string; symbol: string; decision: string; reject_reason: string | null; score: number | null; score_breakdown: unknown; sizing: unknown; headline: string; trade_id: string | null; qty: number | null; entry_price: number | null; event_type: string | null }>(
    `SELECT c.id, c.created_at, c.symbol, c.decision, c.reject_reason, c.score, c.score_breakdown, c.sizing, n.headline, t.id AS trade_id, t.qty, t.entry_price, a.event_type
       FROM candidates c JOIN news_items n ON n.id = c.news_id LEFT JOIN trades t ON t.candidate_id = c.id LEFT JOIN news_analysis a ON a.id = c.analysis_id
      ORDER BY c.created_at DESC LIMIT 400`,
  );
  for (const c of cands) {
    const sb = parseJson<{ tau_effective?: number } | null>(c.score_breakdown);
    const tau = sb?.tau_effective ?? null;
    if (c.decision === "TRADED") {
      const sz = parseJson<{ actualPct?: number } | null>(c.sizing);
      out.push({
        id: `trd-${c.id}`,
        at: toDate(c.created_at),
        kind: "traded",
        line: `Bought ${c.qty ?? "?"} ${c.symbol}${c.entry_price ? ` at ${money(c.entry_price)}` : ""} on ${c.event_type ? `a ${c.event_type.toLowerCase().replace(/_/g, " ")}` : "news"}; score ${c.score?.toFixed(2)} against a bar of ${tau?.toFixed(2) ?? "?"}${sz?.actualPct ? `, ${pct1(sz.actualPct)} of the fund` : ""}`,
        detail: {},
        tradeId: c.trade_id ?? undefined,
        emphasis: true,
      });
    } else {
      const why = c.reject_reason ?? "UNKNOWN";
      out.push({
        id: `rej-${c.id}`,
        at: toDate(c.created_at),
        kind: "rejected",
        line: `${c.decision === "DEFERRED" ? "Deferred" : "Passed on"} ${c.symbol}: ${reasonText(why)}${why === "BELOW_THRESHOLD" && c.score !== null && tau !== null ? ` (${c.score.toFixed(2)} against ${tau.toFixed(2)})` : ""}`,
        detail: { headline: c.headline, reason: why, score: c.score, tau },
      });
    }
  }

  const exits = await db.query<{ id: string; exit_at: string; symbol: string; exit_reason: string; realised_pnl_usd: number; realised_pnl_pct: number; holding_sessions: number | null; outcome_label: string | null }>(
    `SELECT id, exit_at, symbol, exit_reason, realised_pnl_usd, realised_pnl_pct, holding_sessions, outcome_label FROM trades WHERE status = 'CLOSED' AND exit_at IS NOT NULL ORDER BY exit_at DESC LIMIT 200`,
  );
  for (const x of exits) {
    out.push({
      id: `ext-${x.id}`,
      at: toDate(x.exit_at),
      kind: "exited",
      line: `Sold ${x.symbol}: ${exitText(x.exit_reason)}, ${x.realised_pnl_usd >= 0 ? "+" : "−"}${money(x.realised_pnl_usd)} (${x.realised_pnl_pct >= 0 ? "+" : "−"}${Math.abs(x.realised_pnl_pct * 100).toFixed(2)}%) ${x.holding_sessions === 0 ? "the same day" : `after ${x.holding_sessions ?? "?"} session${x.holding_sessions === 1 ? "" : "s"}`}`,
      detail: { outcome: x.outcome_label },
      tradeId: x.id,
    });
  }

  const mails = await db.query<{ id: string; received_at: string; subject: string | null; action: string | null; intent: string | null; validation_result: unknown; applied_policy_version: number | null; sender_allowlisted: boolean; from_address: string }>(
    `SELECT id, received_at, subject, action, intent, validation_result, applied_policy_version, sender_allowlisted, from_address FROM inbound_emails ORDER BY received_at DESC LIMIT 100`,
  );
  for (const m of mails) {
    const v = parseJson<{ applied?: { label: string; from: unknown; to: unknown }[]; refused?: { reason: string }[]; handshake?: unknown[] } | null>(m.validation_result);
    const act = m.action ?? "PENDING";
    const what =
      act === "APPLIED" ? `applied as policy v${m.applied_policy_version}` : act === "REFUSED" ? "refused" : act === "HANDSHAKE_REQUESTED" ? "needs confirmation" : act === "IGNORED_SENDER" ? "ignored (sender not on the allowlist)" : act.toLowerCase().replace(/_/g, " ");
    out.push({
      id: `dir-${m.id}`,
      at: toDate(m.received_at),
      kind: "directive",
      line: `Email from the committee, "${(m.subject ?? "").slice(0, 60)}": ${what}`,
      detail: { applied: v?.applied ?? [], refused: v?.refused ?? [], handshake: v?.handshake ?? [], intent: m.intent, from: m.from_address },
      emphasis: act === "APPLIED" || act === "REFUSED",
    });
  }

  const pols = await db.query<{ version: number; effective_from: string; change_summary: string | null; derived_from: number | null }>(`SELECT version, effective_from, change_summary, derived_from FROM policies WHERE derived_from IS NOT NULL ORDER BY version DESC`);
  for (const p of pols) {
    out.push({ id: `pol-${p.version}`, at: toDate(p.effective_from), kind: "policy", line: `Policy v${p.version} in force: ${p.change_summary ?? "parameters changed"}`, detail: { from: p.derived_from } });
  }

  const risks = await db.query<{ id: string; created_at: string; rule: string; symbol: string | null; computed: unknown }>(
    `SELECT id, created_at, rule, symbol, computed FROM risk_events WHERE breach OR rule IN ('CIRCUIT_BREAKER_TRIPPED','ORPHAN_POSITION','GHOST_POSITION','DIRECTIVE_EXIT','RISK_TRIM','PRE_SUBMIT_REVERIFY','BROKER_REJECTED') ORDER BY created_at DESC LIMIT 100`,
  );
  for (const r of risks) {
    out.push({ id: `rsk-${r.id}`, at: toDate(r.created_at), kind: "risk", line: riskText(r.rule, r.symbol), detail: { computed: parseJson(r.computed) } });
  }

  return out.filter((x) => x.at <= now).sort((a, b) => b.at.getTime() - a.at.getTime() || kindOrder(a.kind) - kindOrder(b.kind)).slice(0, opts.limit ?? 160);
}

const KIND_ORDER: StreamKind[] = ["cycle", "exited", "traded", "rejected", "risk", "policy", "directive", "classified"];
const kindOrder = (k: StreamKind) => KIND_ORDER.indexOf(k);

function reasonText(r: string): string {
  const m: Record<string, string> = {
    BELOW_THRESHOLD: "conviction below the bar",
    LOW_CONFIDENCE: "the model was not confident enough",
    ALREADY_PRICED_IN: "the move looked already priced in",
    NOT_COMPANY_SPECIFIC: "not company-specific news",
    STALE_NEWS: "the news was too old",
    NOT_MATERIAL: "not material",
    IMMATERIAL: "not material",
    DIRECTION_NOT_ACTIONABLE: "not a reason to buy",
    UNCLEAR_DIRECTION: "direction unclear",
    EVENT_NOT_ACTIONABLE: "event type not traded",
    FINAL_DAY: "no new positions on the last day",
    SECTOR_CAP: "sector cap or blocked sector",
    MIN_PRICE: "price under $5",
    MIN_LIQUIDITY: "too thinly traded",
    INSTRUMENT_TYPE: "leveraged or inverse product",
    ASSET_TRADABLE: "not tradable on a US exchange",
    NO_PYRAMIDING: "already held",
    POSITION_CAP: "would breach the position cap",
    CASH_FLOOR: "would breach the cash floor",
    MAX_CONCURRENT: "already at the maximum number of positions",
    KILL_SWITCH: "trading is paused",
    DRAWDOWN_BREAKER: "the daily loss limit tripped",
    DAILY_TRADE_LIMIT: "daily trade limit reached",
  };
  return m[r] ?? r.toLowerCase().replace(/_/g, " ");
}

function exitText(r: string): string {
  const m: Record<string, string> = {
    TAKE_PROFIT: "take-profit hit",
    STOP_LOSS: "stop-loss hit",
    DEADLINE: "3-day limit reached",
    THESIS_INVALIDATED: "the thesis was invalidated by new news",
    DIRECTIVE: "the committee blocked it",
    END_OF_PILOT: "pilot ended",
    CLOSED_EXTERNALLY: "closed outside the system",
  };
  return m[r] ?? r.toLowerCase().replace(/_/g, " ");
}

function riskText(rule: string, symbol: string | null): string {
  const s = symbol ? ` (${symbol})` : "";
  switch (rule) {
    case "CIRCUIT_BREAKER_TRIPPED": return "Daily loss limit tripped: no new positions for the rest of the session.";
    case "ORPHAN_POSITION": return `Broker holds a position with no originating trade${s}; flagged for review, not adopted.`;
    case "GHOST_POSITION": return `Expected position missing at the broker${s}; closed in the record.`;
    case "DIRECTIVE_EXIT": return `Exit forced by a committee instruction${s}.`;
    case "RISK_TRIM": return `Position trimmed back under the cap${s}.`;
    case "PRE_SUBMIT_REVERIFY": return `Order stopped by the final money check before submission${s}.`;
    case "BROKER_REJECTED": return `Broker rejected an order${s}.`;
    default: return `Risk limit event: ${rule.toLowerCase().replace(/_/g, " ")}${s}.`;
  }
}

// ------------------------------------------------------------------------------------------------ trade stories

export interface TradeStory {
  id: string;
  symbol: string;
  company: string;
  sector: string | null;
  status: string;
  qty: number | null;
  entryPrice: number | null;
  entryAt: Date | null;
  exitPrice: number | null;
  exitAt: Date | null;
  exitReason: string | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  holding: number | null;
  outcome: string | null;
  plannedExit: string;
  tp: number | null;
  sl: number | null;
  policyVersion: number;
  clientOrderId: string | null;
  news: { headline: string; url: string; publisher: string | null; source: string; publishedAt: Date; tier: string };
  analysis: { event: string; direction: string; confidence: number; materiality: number | null; rationale: string; invalidation: string | null; model: string } | null;
  thesis: string;
  score: number;
  tau: number | null;
  factors: { key: string; label: string; value: number; weight: number }[];
  sourceTrust: Record<string, number>;
  checks: { rule: string; name: string; passed: boolean; utilisation: number | null; computed: Record<string, unknown> }[];
  binding: { rule: string; name: string; utilisation: number } | null;
  sizing: { norm: number; targetPct: number; targetNotional: number; capHeadroom: number; cashHeadroom: number; sectorHeadroom: number; limitPrice: number; qty: number; actualNotional: number; actualPct: number; binding: string; equity: number; cash: number } | null;
  exitNews: { headline: string; url: string } | null;
}

const FACTOR_LABEL: Record<string, string> = { E: "Event strength", C: "Confidence × materiality", S: "Source trust", F: "Freshness", N: "Novelty", L: "Liquidity" };

export async function getTradeStories(db: Db, opts: { id?: string } = {}): Promise<TradeStory[]> {
  const rows = await db.query<Record<string, unknown>>(
    `SELECT t.*, o.client_order_id, a.name AS company, n.headline, n.url, n.external_id AS news_external_id, n.publisher, n.published_at, s.name AS source, s.tier,
            na.event_type, na.direction, na.confidence, na.materiality, na.rationale, na.invalidation_condition AS na_invalidation, na.model,
            c.gate_summary, c.sizing, xn.headline AS exit_headline, xn.url AS exit_url, xn.external_id AS exit_external_id
       FROM trades t
       LEFT JOIN orders o ON o.id = t.entry_order_id
       LEFT JOIN assets a ON a.symbol = t.symbol
       JOIN news_items n ON n.id = t.news_id
       JOIN sources s ON s.id = n.source_id
       LEFT JOIN news_analysis na ON na.id = t.analysis_id
       LEFT JOIN candidates c ON c.id = t.candidate_id
       LEFT JOIN news_items xn ON xn.id = t.exit_news_id
      WHERE t.status NOT IN ('REJECTED','EXPIRED') ${opts.id ? "AND t.id = $1" : ""}
      ORDER BY COALESCE(t.entry_at, t.created_at) DESC`,
    opts.id ? [opts.id] : [],
  );
  return rows.map((r) => {
    const sb = parseJson<Record<string, unknown>>(r.score_breakdown) ?? {};
    const w = (sb.weights as Record<string, number>) ?? {};
    const gate = parseJson<{ rule_results?: TradeStory["checks"]; binding?: TradeStory["binding"] } | null>(r.gate_summary);
    const sz = parseJson<TradeStory["sizing"]>(r.sizing);
    return {
      id: r.id as string,
      symbol: r.symbol as string,
      company: (r.company as string) ?? (r.symbol as string),
      sector: (r.sector as string) ?? null,
      status: r.status as string,
      qty: r.qty as number | null,
      entryPrice: r.entry_price as number | null,
      entryAt: r.entry_at ? toDate(r.entry_at as string) : null,
      exitPrice: r.exit_price as number | null,
      exitAt: r.exit_at ? toDate(r.exit_at as string) : null,
      exitReason: r.exit_reason as string | null,
      pnlUsd: r.realised_pnl_usd as number | null,
      pnlPct: r.realised_pnl_pct as number | null,
      holding: r.holding_sessions as number | null,
      outcome: r.outcome_label as string | null,
      plannedExit: r.planned_exit_date as string,
      tp: r.take_profit_price as number | null,
      sl: r.stop_loss_price as number | null,
      policyVersion: r.policy_version as number,
      clientOrderId: (r.client_order_id as string) ?? null,
      news: { headline: r.headline as string, url: readableLink(r.url as string, r.news_external_id as string | null), publisher: r.publisher as string | null, source: r.source as string, publishedAt: toDate(r.published_at as string), tier: r.tier as string },
      analysis: r.event_type
        ? { event: r.event_type as string, direction: r.direction as string, confidence: r.confidence as number, materiality: r.materiality as number | null, rationale: r.rationale as string, invalidation: (r.na_invalidation as string) ?? (r.invalidation_condition as string) ?? null, model: r.model as string }
        : null,
      thesis: r.thesis as string,
      score: r.score_at_entry as number,
      tau: (sb.tau_effective as number) ?? null,
      factors: ["E", "C", "S", "F", "N", "L"].map((k) => ({ key: k, label: FACTOR_LABEL[k]!, value: Number(sb[k] ?? 0), weight: Number(w[k] ?? 0) })),
      sourceTrust: (parseJson<Record<string, number>>(r.source_trust_at_entry) ?? {}) as Record<string, number>,
      checks: (gate?.rule_results ?? []).map((c) => ({ rule: c.rule, name: c.name, passed: c.passed, utilisation: c.utilisation ?? null, computed: c.computed ?? {} })),
      binding: gate?.binding ?? null,
      sizing: sz && (sz as { ok?: boolean }).ok !== false ? sz : null,
      exitNews: r.exit_headline ? { headline: r.exit_headline as string, url: readableLink(r.exit_url as string, r.exit_external_id as string | null) } : null,
    };
  });
}

// ------------------------------------------------------------------------------------------------ ops panels

export interface Rejections {
  total: number;
  candidates: number;
  byReason: { reason: string; count: number; examples: { symbol: string; score: number | null; tau: number | null; headline: string }[] }[];
}

export async function getRejections(db: Db): Promise<Rejections> {
  const rows = await db.query<{ reject_reason: string; symbol: string; score: number | null; score_breakdown: unknown; headline: string }>(
    `SELECT c.reject_reason, c.symbol, c.score, c.score_breakdown, n.headline FROM candidates c JOIN news_items n ON n.id = c.news_id WHERE c.decision <> 'TRADED' ORDER BY c.created_at DESC`,
  );
  const total = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM candidates`))[0]?.n ?? 0;
  const m = new Map<string, Rejections["byReason"][number]>();
  for (const r of rows) {
    const k = r.reject_reason ?? "UNKNOWN";
    if (!m.has(k)) m.set(k, { reason: k, count: 0, examples: [] });
    const e = m.get(k)!;
    e.count++;
    if (e.examples.length < 3) e.examples.push({ symbol: r.symbol, score: r.score, tau: parseJson<{ tau_effective?: number } | null>(r.score_breakdown)?.tau_effective ?? null, headline: r.headline });
  }
  return { total: rows.length, candidates: total, byReason: [...m.values()].sort((a, b) => b.count - a.count) };
}

export interface Gauge {
  key: string;
  label: string;
  value: number;
  limit: number;
  /** how full: value / limit (for floors: how much of the room above the floor is used) */
  use: number;
  text: string;
  note?: string;
}

export interface RiskPanel {
  gauges: Gauge[];
  perPosition: { symbol: string; pct: number }[];
  sectors: { sector: string; pct: number }[];
  cap: number;
  capEval: number;
  events: { at: Date; rule: string; symbol: string | null; text: string }[];
  policyVersion: number;
}

export async function getRisk(db: Db): Promise<RiskPanel | null> {
  const e = env();
  const s = (await db.query<{ equity: number; cash: number; day_pnl_usd: number; cum_pnl_usd: number; taken_at: string }>(`SELECT equity, cash, day_pnl_usd, cum_pnl_usd, taken_at FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0];
  if (!s) return null;
  const pol = await activePolicy(db);
  const p = pol.params;
  const pos = await db.query<{ symbol: string; pct_of_equity: number; sector: string | null }>(
    `SELECT ps.symbol, ps.pct_of_equity, a.sector FROM positions_snapshot ps LEFT JOIN assets a ON a.symbol = ps.symbol WHERE ps.taken_at = $1 ORDER BY ps.pct_of_equity DESC`,
    [s.taken_at],
  );
  const sectors = new Map<string, number>();
  for (const x of pos) sectors.set(x.sector ?? "Unknown", (sectors.get(x.sector ?? "Unknown") ?? 0) + x.pct_of_equity);
  const largest = pos[0]?.pct_of_equity ?? 0;
  const topSector = [...sectors.entries()].sort((a, b) => b[1] - a[1])[0];
  const cashPct = s.cash / s.equity;
  const dayPct = s.day_pnl_usd / (s.equity - s.day_pnl_usd);
  const cumPct = s.cum_pnl_usd / e.pilot.initialCapital;
  const gauges: Gauge[] = [
    { key: "cap", label: "Largest position", value: largest, limit: p.max_position_pct, use: largest / p.max_position_pct, text: `${pct1(largest)} of a ${pct1(p.max_position_pct)} cap`, note: `New buys are sized to stay under ${pct1(p.position_cap_eval_pct)}.` },
    { key: "cash", label: "Cash", value: cashPct, limit: p.cash_floor_pct, use: cashPct <= p.cash_floor_pct ? 1 : (1 - cashPct) / (1 - p.cash_floor_pct), text: `${pct1(cashPct)} held, floor ${pct1(p.cash_floor_pct)}` },
    { key: "sector", label: topSector ? `Largest sector (${topSector[0]})` : "Largest sector", value: topSector?.[1] ?? 0, limit: p.sector_cap_pct, use: (topSector?.[1] ?? 0) / p.sector_cap_pct, text: `${pct1(topSector?.[1] ?? 0)} of a ${pct1(p.sector_cap_pct)} cap` },
    { key: "positions", label: "Open positions", value: pos.length, limit: p.max_concurrent_positions, use: pos.length / p.max_concurrent_positions, text: `${pos.length} of ${p.max_concurrent_positions}` },
    { key: "day", label: "Today's loss limit", value: dayPct, limit: -p.daily_drawdown_limit_pct, use: dayPct >= 0 ? 0 : Math.min(1, -dayPct / p.daily_drawdown_limit_pct), text: `${dayPct >= 0 ? "+" : "−"}${Math.abs(dayPct * 100).toFixed(2)}% today, halts at −${(p.daily_drawdown_limit_pct * 100).toFixed(1)}%` },
    { key: "cum", label: "Pilot loss limit", value: cumPct, limit: -p.cumulative_drawdown_limit_pct, use: cumPct >= 0 ? 0 : Math.min(1, -cumPct / p.cumulative_drawdown_limit_pct), text: `${cumPct >= 0 ? "+" : "−"}${Math.abs(cumPct * 100).toFixed(2)}% overall, halts at −${(p.cumulative_drawdown_limit_pct * 100).toFixed(1)}%` },
  ];
  const ev = await db.query<{ created_at: string; rule: string; symbol: string | null }>(
    `SELECT created_at, rule, symbol FROM risk_events WHERE breach OR rule NOT LIKE 'RG-%' AND rule <> 'THESIS_CHECK' ORDER BY created_at DESC LIMIT 12`,
  );
  return {
    gauges,
    perPosition: pos.map((x) => ({ symbol: x.symbol, pct: x.pct_of_equity })),
    sectors: [...sectors.entries()].map(([sector, pct]) => ({ sector, pct })).sort((a, b) => b.pct - a.pct),
    cap: p.max_position_pct,
    capEval: p.position_cap_eval_pct,
    events: ev.map((r) => ({ at: toDate(r.created_at), rule: r.rule, symbol: r.symbol, text: riskText(r.rule, r.symbol) })),
    policyVersion: pol.version,
  };
}

export interface Compliance {
  directive: { subject: string; receivedAt: Date; effectiveAt: Date; version: number; summary: string } | null;
  rows: { symbol: string; sector: string | null; entryAt: Date; pct: number; capInForce: number; floorInForce: number; blockedSectors: string[]; version: number; after: boolean; ok: boolean; note: string }[];
  exitsForced: { symbol: string; at: Date; reason: string }[];
}

export async function getCompliance(db: Db): Promise<Compliance> {
  const d = (await db.query<{ subject: string; received_at: string; applied_policy_version: number; effective_from: string; change_summary: string }>(
    `SELECT i.subject, i.received_at, i.applied_policy_version, p.effective_from, p.change_summary FROM inbound_emails i JOIN policies p ON p.version = i.applied_policy_version
      WHERE i.action = 'APPLIED' ORDER BY i.received_at DESC LIMIT 1`,
  ))[0];
  if (!d) return { directive: null, rows: [], exitsForced: [] };
  const eff = toDate(d.effective_from);
  const rows = await db.query<{ symbol: string; sector: string | null; entry_at: string; entry_notional: number; equity_at_entry: number; policy_version: number; params: unknown }>(
    `SELECT t.symbol, t.sector, t.entry_at, t.entry_notional, t.equity_at_entry, t.policy_version, p.params FROM trades t JOIN policies p ON p.version = t.policy_version
      WHERE t.entry_at IS NOT NULL AND t.entry_at >= $1::timestamptz - interval '1 day' ORDER BY t.entry_at`,
    [eff.toISOString()],
  );
  const exits = await db.query<{ symbol: string; exit_at: string; exit_reason: string }>(`SELECT symbol, exit_at, exit_reason FROM trades WHERE exit_reason = 'DIRECTIVE' AND exit_at >= $1 ORDER BY exit_at`, [eff.toISOString()]);
  return {
    directive: { subject: d.subject, receivedAt: toDate(d.received_at), effectiveAt: eff, version: d.applied_policy_version, summary: d.change_summary },
    rows: rows.map((r) => {
      const p = parseJson<{ max_position_pct: number; cash_floor_pct: number; blocked_sectors?: string[] }>(r.params);
      const pctv = r.entry_notional / r.equity_at_entry;
      const blocked = p.blocked_sectors ?? [];
      const after = toDate(r.entry_at) >= eff;
      const sectorOk = !r.sector || !blocked.includes(r.sector);
      const capOk = pctv <= p.max_position_pct;
      return {
        symbol: r.symbol, sector: r.sector, entryAt: toDate(r.entry_at), pct: pctv, capInForce: p.max_position_pct, floorInForce: p.cash_floor_pct, blockedSectors: blocked, version: r.policy_version, after,
        ok: sectorOk && capOk,
        note: !capOk ? "above the cap in force" : !sectorOk ? "in a blocked sector" : after ? "within the new rules" : "before the instruction",
      };
    }),
    exitsForced: exits.map((x) => ({ symbol: x.symbol, at: toDate(x.exit_at), reason: x.exit_reason })),
  };
}

export interface TrustRow {
  id: number;
  name: string;
  tier: string;
  alpha: number;
  beta: number;
  alphaPrior: number;
  betaPrior: number;
  mean: number;
  prior: number;
  sd: number;
  n: number;
  suspended: boolean;
  enabled: boolean;
  history: { t: Date; mean: number; sd: number }[];
}

const betaSd = (a: number, b: number) => Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));

export async function getTrust(db: Db): Promise<TrustRow[]> {
  const rows = await db.query<{ id: number; name: string; tier: string; enabled: boolean; suspended_at: string | null; alpha: number; beta: number; alpha_prior: number; beta_prior: number; observations: number }>(
    `SELECT s.id, s.name, s.tier, s.enabled, s.suspended_at, r.alpha, r.beta, r.alpha_prior, r.beta_prior, r.observations FROM sources s JOIN source_reliability r ON r.source_id = s.id ORDER BY (r.alpha / (r.alpha + r.beta)) DESC`,
  );
  const hist = await db.query<{ source_id: number; created_at: string; alpha_after: number; beta_after: number }>(`SELECT source_id, created_at, alpha_after, beta_after FROM source_reliability_history ORDER BY created_at`);
  return rows.map((r) => {
    const start = { t: new Date(`${env().pilot.startDate}T14:30:00Z`), mean: r.alpha_prior / (r.alpha_prior + r.beta_prior), sd: betaSd(r.alpha_prior, r.beta_prior) };
    const h = hist.filter((x) => x.source_id === r.id).map((x) => ({ t: toDate(x.created_at), mean: x.alpha_after / (x.alpha_after + x.beta_after), sd: betaSd(x.alpha_after, x.beta_after) }));
    return {
      id: r.id, name: r.name, tier: r.tier, alpha: r.alpha, beta: r.beta, alphaPrior: r.alpha_prior, betaPrior: r.beta_prior,
      mean: r.alpha / (r.alpha + r.beta), prior: start.mean, sd: betaSd(r.alpha, r.beta), n: r.observations, suspended: !!r.suspended_at, enabled: r.enabled,
      history: [start, ...h],
    };
  });
}

export interface DirectiveRow {
  id: string;
  at: Date;
  from: string;
  subject: string;
  body: string;
  intent: string | null;
  action: string;
  allowlisted: boolean;
  version: number | null;
  applied: { label: string; from: unknown; to: unknown }[];
  refused: { reason: string }[];
  handshake: { label: string; from: unknown; to: unknown }[];
  ackSent: boolean;
}

export async function getDirectives(db: Db): Promise<DirectiveRow[]> {
  const rows = await db.query<{ id: string; received_at: string; from_address: string; subject: string | null; body_text: string | null; intent: string | null; action: string | null; sender_allowlisted: boolean; applied_policy_version: number | null; validation_result: unknown; ack_email_id: string | null }>(
    `SELECT id, received_at, from_address, subject, body_text, intent, action, sender_allowlisted, applied_policy_version, validation_result, ack_email_id FROM inbound_emails ORDER BY received_at DESC LIMIT 30`,
  );
  return rows.map((r) => {
    const v = parseJson<{ applied?: DirectiveRow["applied"]; refused?: DirectiveRow["refused"]; handshake?: DirectiveRow["handshake"] } | null>(r.validation_result);
    return {
      id: r.id, at: toDate(r.received_at), from: r.from_address, subject: r.subject ?? "", body: r.body_text ?? "", intent: r.intent, action: r.action ?? "PENDING", allowlisted: r.sender_allowlisted,
      version: r.applied_policy_version, applied: v?.applied ?? [], refused: v?.refused ?? [], handshake: v?.handshake ?? [], ackSent: !!r.ack_email_id,
    };
  });
}

export interface CostDay {
  day: string;
  fast: number;
  strong: number;
  other: number;
  total: number;
}

export async function getCosts(db: Db): Promise<{ days: CostDay[]; total: number; perTrade: number | null; today: number; budgetDaily: number }> {
  const e = env();
  const rows = await db.query<{ day: string; model: string | null; service: string; usd: number }>(
    `SELECT to_char((occurred_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS day, model, service, sum(total_usd)::float AS usd FROM cost_ledger GROUP BY 1,2,3 ORDER BY 1`,
  );
  const m = new Map<string, CostDay>();
  for (const r of rows) {
    if (!m.has(r.day)) m.set(r.day, { day: r.day, fast: 0, strong: 0, other: 0, total: 0 });
    const d = m.get(r.day)!;
    if (r.service === "GEMINI" && r.model && (r.model === e.gemini.modelStrong || /pro|strong/.test(r.model))) d.strong += r.usd;
    else if (r.service === "GEMINI") d.fast += r.usd;
    else d.other += r.usd;
    d.total += r.usd;
  }
  const days = [...m.values()].filter((d) => d.day >= e.pilot.startDate);
  const total = days.reduce((s, d) => s + d.total, 0);
  const trades = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM trades WHERE status NOT IN ('REJECTED','EXPIRED')`))[0]?.n ?? 0;
  const today = m.get(zonedDate(clockNow(), ET))?.total ?? 0;
  return { days, total, perTrade: trades ? total / trades : null, today, budgetDaily: Number(process.env.DAILY_COST_BUDGET_USD ?? 2) };
}

export interface JobHealth {
  job: string;
  at: Date;
  status: string;
  ms: number | null;
}

export async function getJobs(db: Db): Promise<JobHealth[]> {
  const rows = await db.query<{ job: string; started_at: string; status: string; duration_ms: number | null }>(
    `SELECT DISTINCT ON (job) job, started_at, status, duration_ms FROM job_runs ORDER BY job, started_at DESC`,
  );
  return rows.map((r) => ({ job: r.job, at: toDate(r.started_at), status: r.status, ms: r.duration_ms }));
}

/** Failing checks from the most recent health job (dashboards never call the broker or the model themselves). */
export async function getAlerts(db: Db): Promise<{ at: Date | null; items: { key: string; detail: string }[] }> {
  const r = (await db.query<{ started_at: string; detail: unknown }>(`SELECT started_at, detail FROM job_runs WHERE job = 'health' AND detail IS NOT NULL ORDER BY started_at DESC LIMIT 1`))[0];
  if (!r) return { at: null, items: [] };
  const d = parseJson<{ checks?: Record<string, { ok: boolean; detail: string }> }>(r.detail) ?? {};
  const items = Object.entries(d.checks ?? {}).filter(([k, c]) => !c.ok && k !== "scheduler").map(([key, c]) => ({ key, detail: String(c.detail) }));
  return { at: toDate(r.started_at), items };
}

// ------------------------------------------------------------------------------------------------ family

export interface FamilyView {
  name: string;
  units: number;
  totalUnits: number;
  share: number;
  value: number;
  initial: number;
  pnl: number;
  pnlPct: number;
  holdings: { name: string; symbol: string; value: number; plannedExit: string | null; event: string | null }[];
  takenAt: Date | null;
}

export async function getFamily(db: Db, token: string): Promise<FamilyView | null> {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
  const f = (await db.query<{ name: string; units: number; initial_capital: number }>(`SELECT name, units, initial_capital FROM families WHERE access_token = $1`, [token]))[0];
  if (!f) return null;
  const total = (await db.query<{ u: number }>(`SELECT COALESCE(sum(units),0)::float AS u FROM families`))[0]!.u || 1;
  const s = await getSummary(db);
  const share = f.units / total;
  const equity = s?.equity ?? env().pilot.initialCapital;
  const value = equity * share;
  const initial = env().pilot.initialCapital * share;
  return {
    name: f.name, units: f.units, totalUnits: total, share, value, initial, pnl: value - initial, pnlPct: (value - initial) / initial,
    holdings: (s?.positions ?? []).map((p) => ({ name: p.name, symbol: p.symbol, value: p.value * share, plannedExit: p.plannedExit, event: p.event })),
    takenAt: s?.takenAt ?? null,
  };
}

export async function getEvidence(db: Db, ext: string) {
  return (await db.query<{ headline: string; body_excerpt: string | null; published_at: string; publisher: string | null; source: string; symbols: string[]; url: string }>(
    `SELECT n.headline, n.body_excerpt, n.published_at, n.publisher, s.name AS source, n.symbols, n.url FROM news_items n JOIN sources s ON s.id = n.source_id WHERE n.external_id = $1 OR n.url = $2 LIMIT 1`,
    [ext, `/evidence/ext/${ext}`],
  ))[0] ?? null;
}
