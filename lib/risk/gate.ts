/**
 * Risk & compliance gate (§19). The most important module in the system.
 *
 * Contract (§19.2):
 *  - Evaluates ALL 17 rules, never short-circuits: the operator sees every reason a trade failed.
 *  - Returns { allowed, rule_results[], computed_values, policy_version, binding }.
 *  - Throws nothing: an internal error yields allowed=false with reason GATE_ERROR. FAIL CLOSED.
 *  - Pure with respect to its inputs: no network, no clock reads, no model. Replayable.
 */
import type { PolicyParams } from "@/lib/policy/schema";
import { HARD_LIMITS } from "@/lib/policy/schema";

export const RULES = [
  ["RG-01", "THESIS_REQUIRED"],
  ["RG-02", "POSITION_CAP"],
  ["RG-03", "CASH_FLOOR"],
  ["RG-04", "NO_MARGIN"],
  ["RG-05", "MAX_CONCURRENT"],
  ["RG-06", "SECTOR_CAP"],
  ["RG-07", "NO_PYRAMIDING"],
  ["RG-08", "ASSET_TRADABLE"],
  ["RG-09", "MIN_PRICE"],
  ["RG-10", "MIN_LIQUIDITY"],
  ["RG-11", "INSTRUMENT_TYPE"],
  ["RG-12", "DRAWDOWN_BREAKER"],
  ["RG-13", "KILL_SWITCH"],
  ["RG-14", "ENTRY_WINDOW"],
  ["RG-15", "MIN_QTY"],
  ["RG-16", "FINAL_DAY"],
  ["RG-17", "NOT_HALTED"],
] as const;

export type RuleId = (typeof RULES)[number][0];
export type RuleName = (typeof RULES)[number][1] | "GATE_ERROR";

export interface GateCandidate {
  newsId: string | null;
  analysisId: string | null;
  thesis: string | null;
  symbol: string;
  sector: string;
}

export interface GateOrder {
  qty: number;
  limitPrice: number;
  notional: number;
}

export interface GateAccount {
  equity: number;
  cash: number;
  buyingPower: number;
  equityAtSessionOpen: number;
  initialCapital: number;
}

export interface GatePosition {
  symbol: string;
  marketValue: number;
  sector: string;
}

export interface GateAsset {
  exists: boolean;
  tradable: boolean;
  status: string; // "active"
  exchange: string;
  isOtc: boolean;
  leveragedOrInverse: boolean;
  lastPrice: number | null;
  avgVolume20d: number | null;
  spreadBps: number | null;
  quoteAvailable: boolean;
  halted: boolean;
}

export interface GateClock {
  now: Date;
  isOpen: boolean;
  sessionOpen: Date | null;
  sessionClose: Date | null;
  tradingDate: string; // ET YYYY-MM-DD
  pilotStartDate: string;
  pilotEndDate: string;
}

export interface GateSystem {
  tradingEnabled: boolean;
  entriesHaltedUntil: Date | null;
}

export interface GateInput {
  candidate: GateCandidate;
  order: GateOrder;
  account: GateAccount;
  positions: GatePosition[];
  liveSymbols: string[]; // symbols with PENDING/OPEN/CLOSING trades
  asset: GateAsset;
  policy: PolicyParams;
  policyVersion: number;
  clock: GateClock;
  system: GateSystem;
}

export interface RuleResult {
  rule: RuleId | "GATE";
  name: RuleName;
  passed: boolean;
  /** Fraction of the limit consumed (0..∞) for quantitative rules; drives the "binding constraint". */
  utilisation?: number;
  computed: Record<string, unknown>;
  note?: string;
}

export interface GateResult {
  allowed: boolean;
  rule_results: RuleResult[];
  failed: RuleName[];
  computed_values: Record<string, number>;
  policy_version: number;
  binding: { rule: string; name: RuleName; utilisation: number } | null;
  error?: string;
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const LEVERAGED_PATTERN = /\b(2X|3X|ULTRA|BULL|BEAR|INVERSE|SHORT)\b/i;

function evaluateUnsafe(i: GateInput): GateResult {
  const p = i.policy;
  const { equity, cash } = i.account;
  if (!(equity > 0) || !Number.isFinite(cash)) throw new Error("account state invalid");
  const notional = i.order.qty * i.order.limitPrice;
  const results: RuleResult[] = [];
  const add = (idx: number, passed: boolean, computed: Record<string, unknown>, utilisation?: number, note?: string) => {
    const [rule, name] = RULES[idx]!;
    results.push({ rule, name, passed, computed, ...(utilisation !== undefined ? { utilisation: r4(utilisation) } : {}), ...(note ? { note } : {}) });
  };

  // RG-01 THESIS_REQUIRED -- persisted news item, analysis row, non-empty rationale (INV-4)
  const thesisOk = !!i.candidate.newsId && !!i.candidate.analysisId && typeof i.candidate.thesis === "string" && i.candidate.thesis.trim().length > 0;
  add(0, thesisOk, { news_id: i.candidate.newsId, analysis_id: i.candidate.analysisId, thesis_chars: i.candidate.thesis?.trim().length ?? 0 });

  // RG-02 POSITION_CAP -- (existing + order) <= cap_eval · equity  (cap 10%, evaluated at 9.5%)
  const existing = i.positions.filter((x) => x.symbol === i.candidate.symbol).reduce((s, x) => s + x.marketValue, 0);
  const capEval = Math.min(p.position_cap_eval_pct, HARD_LIMITS.MAX_POSITION_PCT - HARD_LIMITS.POSITION_BUFFER_PCT);
  const capLimit = capEval * equity;
  const postPct = (existing + notional) / equity;
  add(1, existing + notional <= capLimit + 1e-9, { existing_value: r4(existing), order_notional: r4(notional), post_trade_pct: r4(postPct), cap_pct: p.max_position_pct, evaluated_at_pct: capEval }, (existing + notional) / capLimit);

  // RG-03 CASH_FLOOR -- cash − order >= floor · equity
  const floor = p.cash_floor_pct * equity;
  const cashAfter = cash - notional;
  add(2, cashAfter >= floor - 1e-9, { cash, order_notional: r4(notional), cash_after: r4(cashAfter), floor_usd: r4(floor), floor_pct: p.cash_floor_pct },
    cash - floor > 0 ? notional / (cash - floor) : notional > 0 ? Infinity : 1);

  // RG-04 NO_MARGIN -- affordable from cash alone; buying_power is never consulted for sizing
  add(3, notional <= cash + 1e-9, { order_notional: r4(notional), cash, buying_power_ignored: i.account.buyingPower, margin_available: i.account.buyingPower > cash }, cash > 0 ? notional / cash : Infinity);

  // RG-05 MAX_CONCURRENT -- open_positions < max_positions
  const openCount = new Set([...i.positions.map((x) => x.symbol), ...i.liveSymbols]).size;
  add(4, openCount < p.max_concurrent_positions, { open_positions: openCount, max_positions: p.max_concurrent_positions }, (openCount + 1) / p.max_concurrent_positions);

  // RG-06 SECTOR_CAP -- post-trade sector exposure <= cap; sector not blocked
  const sectorValue = i.positions.filter((x) => x.sector === i.candidate.sector).reduce((s, x) => s + x.marketValue, 0);
  const sectorLimit = p.sector_cap_pct * equity;
  const sectorBlocked = p.blocked_sectors.includes(i.candidate.sector);
  add(5, sectorValue + notional <= sectorLimit + 1e-9 && !sectorBlocked, { sector: i.candidate.sector, sector_value: r4(sectorValue), post_trade_pct: r4((sectorValue + notional) / equity), cap_pct: p.sector_cap_pct, sector_blocked: sectorBlocked },
    (sectorValue + notional) / sectorLimit, sectorBlocked ? "sector blocked by policy" : undefined);

  // RG-07 NO_PYRAMIDING -- no existing open position in this symbol
  const held = i.positions.some((x) => x.symbol === i.candidate.symbol) || i.liveSymbols.includes(i.candidate.symbol);
  add(6, !held, { already_held: held });

  // RG-08 ASSET_TRADABLE -- exists, tradable, active, not OTC
  const a = i.asset;
  add(7, a.exists && a.tradable && a.status === "active" && !a.isOtc && a.exchange.toUpperCase() !== "OTC", { exists: a.exists, tradable: a.tradable, status: a.status, exchange: a.exchange, otc: a.isOtc });

  // RG-09 MIN_PRICE
  add(8, a.lastPrice !== null && a.lastPrice >= p.min_price, { last_price: a.lastPrice, min_price: p.min_price });

  // RG-10 MIN_LIQUIDITY -- 20d avg volume and spread
  const volOk = a.avgVolume20d !== null && a.avgVolume20d >= p.min_avg_volume;
  const spreadOk = a.spreadBps === null || a.spreadBps <= p.max_spread_bps;
  add(9, volOk && spreadOk, { avg_volume_20d: a.avgVolume20d, min_avg_volume: p.min_avg_volume, spread_bps: a.spreadBps, max_spread_bps: p.max_spread_bps },
    undefined, a.spreadBps === null ? "spread unavailable on the IEX feed; volume screen applied" : undefined);

  // RG-11 INSTRUMENT_TYPE -- not leveraged, not inverse, not blocklisted
  const blocked = p.blocked_tickers.map((t) => t.toUpperCase()).includes(i.candidate.symbol.toUpperCase());
  add(10, !a.leveragedOrInverse && !blocked, { leveraged_or_inverse: a.leveragedOrInverse, blocklisted: blocked });

  // RG-12 DRAWDOWN_BREAKER -- session > −3%, cumulative > −6%, and not halted for the session
  const sessionPl = (equity - i.account.equityAtSessionOpen) / i.account.equityAtSessionOpen;
  const cumPl = (equity - i.account.initialCapital) / i.account.initialCapital;
  const halted = !!i.system.entriesHaltedUntil && i.system.entriesHaltedUntil > i.clock.now;
  add(11, sessionPl > -p.daily_drawdown_limit_pct && cumPl > -p.cumulative_drawdown_limit_pct && !halted,
    { session_pl_pct: r4(sessionPl), daily_limit_pct: -p.daily_drawdown_limit_pct, cumulative_pl_pct: r4(cumPl), cumulative_limit_pct: -p.cumulative_drawdown_limit_pct, entries_halted: halted },
    Math.max(sessionPl < 0 ? -sessionPl / p.daily_drawdown_limit_pct : 0, cumPl < 0 ? -cumPl / p.cumulative_drawdown_limit_pct : 0));

  // RG-13 KILL_SWITCH
  add(12, i.system.tradingEnabled && p.trading_enabled, { system_trading_enabled: i.system.tradingEnabled, policy_trading_enabled: p.trading_enabled });

  // RG-14 ENTRY_WINDOW -- open, ≥5 min after open, >30 min before close
  const c = i.clock;
  const sinceOpen = c.sessionOpen ? (c.now.getTime() - c.sessionOpen.getTime()) / 60000 : null;
  const toClose = c.sessionClose ? (c.sessionClose.getTime() - c.now.getTime()) / 60000 : null;
  add(13, c.isOpen && sinceOpen !== null && toClose !== null && sinceOpen >= p.entry_window_open_offset_min && toClose > p.entry_window_close_offset_min,
    { market_open: c.isOpen, minutes_since_open: sinceOpen === null ? null : r4(sinceOpen), minutes_to_close: toClose === null ? null : r4(toClose), open_offset: p.entry_window_open_offset_min, close_offset: p.entry_window_close_offset_min });

  // RG-15 MIN_QTY -- floor(notional / price) >= 1
  add(14, Number.isInteger(i.order.qty) && i.order.qty >= 1, { qty: i.order.qty });

  // RG-16 FINAL_DAY -- not the last session of the pilot (nor after it, nor before it starts)
  add(15, c.tradingDate < c.pilotEndDate && c.tradingDate >= c.pilotStartDate, { trading_date: c.tradingDate, pilot_end_date: c.pilotEndDate, pilot_start_date: c.pilotStartDate });

  // RG-17 NOT_HALTED -- quote retrievable, symbol not halted
  add(16, a.quoteAvailable && !a.halted, { quote_available: a.quoteAvailable, halted: a.halted });

  const failed = results.filter((r) => !r.passed).map((r) => r.name);
  const quantitative = results.filter((r) => r.utilisation !== undefined && Number.isFinite(r.utilisation));
  const top = quantitative.sort((x, y) => (y.utilisation ?? 0) - (x.utilisation ?? 0))[0];
  return {
    allowed: failed.length === 0 && results.length === RULES.length,
    rule_results: results.sort((x, y) => (x.rule < y.rule ? -1 : 1)),
    failed,
    computed_values: {
      equity, cash, order_notional: r4(notional), post_trade_pct: r4(postPct), cash_after: r4(cashAfter),
      session_pl_pct: r4(sessionPl), cumulative_pl_pct: r4(cumPl), open_positions: openCount,
    },
    policy_version: i.policyVersion,
    binding: top ? { rule: top.rule, name: top.name, utilisation: top.utilisation! } : null,
  };
}

/** Pure, total, fail-closed. */
export function evaluate(i: GateInput): GateResult {
  try {
    return evaluateUnsafe(i);
  } catch (e) {
    return {
      allowed: false,
      rule_results: [{ rule: "GATE", name: "GATE_ERROR", passed: false, computed: { error: e instanceof Error ? e.message : String(e) } }],
      failed: ["GATE_ERROR"],
      computed_values: {},
      policy_version: typeof i?.policyVersion === "number" ? i.policyVersion : -1,
      binding: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Instrument screen used by entity resolution too (§15.3 INSTRUMENT_EXCLUDED). */
export function looksLeveragedOrInverse(name: string): boolean {
  return LEVERAGED_PATTERN.test(name);
}
