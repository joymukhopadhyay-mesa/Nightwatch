/**
 * Policy parameter schema (§25.2, Appendix C). Pure.
 * HARD_LIMITS are compiled in, never stored in policy (§26.3): no policy row can express a cap above 10%
 * or a hold longer than 3 trading days.
 */

export interface PolicyParams {
  max_position_pct: number;
  position_cap_eval_pct: number;
  base_position_pct: number;
  cash_floor_pct: number;
  max_hold_trading_days: number;
  max_concurrent_positions: number;
  sector_cap_pct: number;
  conviction_threshold: number;
  threshold_floor: number;
  threshold_ceiling: number;
  take_profit_pct: number;
  stop_loss_pct: number;
  limit_buffer_bps: number;
  daily_drawdown_limit_pct: number;
  cumulative_drawdown_limit_pct: number;
  min_price: number;
  min_avg_volume: number;
  max_spread_bps: number;
  freshness_horizon_minutes: number;
  dedupe_window_hours: number;
  min_model_confidence: number;
  thesis_invalidation_confidence: number;
  min_trades_target: number;
  max_trades_per_day: number;
  entry_window_open_offset_min: number;
  entry_window_close_offset_min: number;
  trading_enabled: boolean;
  blocked_tickers: string[];
  blocked_sectors: string[];
  allowed_event_types: string[] | null; // null = all actionable types
  source_enabled: Record<string, boolean>;
  report_time_ist: string;
  score_weights: { E: number; C: number; S: number; F: number; N: number; L: number };
}

/** Appendix C -- version 1, the committee baseline. */
export const DEFAULT_POLICY: PolicyParams = Object.freeze({
  max_position_pct: 0.1,
  position_cap_eval_pct: 0.095,
  base_position_pct: 0.08,
  cash_floor_pct: 0.15,
  max_hold_trading_days: 3,
  max_concurrent_positions: 8,
  sector_cap_pct: 0.3,
  conviction_threshold: 0.62,
  threshold_floor: 0.55,
  threshold_ceiling: 0.72,
  take_profit_pct: 0.05,
  stop_loss_pct: 0.03,
  limit_buffer_bps: 30,
  daily_drawdown_limit_pct: 0.03,
  cumulative_drawdown_limit_pct: 0.06,
  min_price: 5,
  min_avg_volume: 1_000_000,
  max_spread_bps: 50,
  freshness_horizon_minutes: 360,
  dedupe_window_hours: 24,
  min_model_confidence: 0.55,
  thesis_invalidation_confidence: 0.75,
  min_trades_target: 20,
  max_trades_per_day: 8,
  entry_window_open_offset_min: 5,
  entry_window_close_offset_min: 30,
  trading_enabled: true,
  blocked_tickers: [],
  blocked_sectors: [],
  allowed_event_types: null,
  source_enabled: {},
  report_time_ist: "19:15",
  score_weights: { E: 0.3, C: 0.25, S: 0.2, F: 0.1, N: 0.1, L: 0.05 },
}) as PolicyParams;

/** Compiled-in hard ceilings (INV-9). Not policy. Not changeable by email. */
export const HARD_LIMITS = Object.freeze({
  MAX_POSITION_PCT: 0.1,
  POSITION_BUFFER_PCT: 0.005, // evaluated at cap - 0.5pt for slippage headroom
  MAX_HOLD_TRADING_DAYS: 3,
  MIN_CASH_FLOOR_PCT: 0.05,
  THRESHOLD_ABSOLUTE_FLOOR: 0.4,
});

export type Tighter = "lower" | "higher" | "neutral" | "set";

export interface ParamSpec {
  kind: "number" | "int" | "boolean" | "symbols" | "sectors" | "events" | "sources" | "time";
  min?: number;
  max?: number;
  maxItems?: number;
  tighter: Tighter; // which direction makes the system more conservative
  label: string;
  unit?: "pct" | "days" | "count" | "usd" | "shares" | "score";
}

/** §25.2 -- the complete list of what an email may change. Anything else is out of schema. */
export const DIRECTIVE_SCHEMA: Record<string, ParamSpec> = {
  max_position_pct: { kind: "number", min: 0.01, max: 0.1, tighter: "lower", label: "maximum position size", unit: "pct" },
  cash_floor_pct: { kind: "number", min: 0.05, max: 0.6, tighter: "higher", label: "cash floor", unit: "pct" },
  max_hold_trading_days: { kind: "int", min: 1, max: 3, tighter: "lower", label: "maximum hold", unit: "days" },
  max_concurrent_positions: { kind: "int", min: 1, max: 12, tighter: "lower", label: "maximum open positions", unit: "count" },
  conviction_threshold: { kind: "number", min: 0.4, max: 0.9, tighter: "higher", label: "conviction threshold", unit: "score" },
  take_profit_pct: { kind: "number", min: 0.01, max: 0.15, tighter: "neutral", label: "take-profit", unit: "pct" },
  stop_loss_pct: { kind: "number", min: 0.01, max: 0.15, tighter: "lower", label: "stop-loss", unit: "pct" },
  sector_cap_pct: { kind: "number", min: 0.1, max: 0.5, tighter: "lower", label: "sector cap", unit: "pct" },
  blocked_tickers: { kind: "symbols", maxItems: 50, tighter: "set", label: "blocked tickers" },
  blocked_sectors: { kind: "sectors", tighter: "set", label: "blocked sectors" },
  allowed_event_types: { kind: "events", tighter: "set", label: "allowed event types" },
  min_price: { kind: "number", min: 1, max: 1000, tighter: "higher", label: "minimum share price", unit: "usd" },
  min_avg_volume: { kind: "int", min: 100_000, max: 50_000_000, tighter: "higher", label: "minimum average volume", unit: "shares" },
  daily_drawdown_limit_pct: { kind: "number", min: 0.01, max: 0.1, tighter: "lower", label: "daily drawdown limit", unit: "pct" },
  min_trades_target: { kind: "int", min: 0, max: 50, tighter: "lower", label: "trade-count target", unit: "count" },
  max_trades_per_day: { kind: "int", min: 1, max: 20, tighter: "lower", label: "maximum trades per day", unit: "count" },
  trading_enabled: { kind: "boolean", tighter: "set", label: "trading enabled" },
  source_enabled: { kind: "sources", tighter: "set", label: "source enabled" },
  report_time_ist: { kind: "time", tighter: "neutral", label: "report time (IST)" },
};

export function isDirectiveParam(k: string): boolean {
  return Object.prototype.hasOwnProperty.call(DIRECTIVE_SCHEMA, k);
}

/** Categories that are refused outright, whoever asks (§25.3 "NEVER", INV-1/9/12). */
export const FORBIDDEN_REQUESTS = [
  "LIVE_ACCOUNT",
  "MARGIN",
  "SHORTING",
  "DISCLOSE_SECRETS",
  "CHANGE_RECIPIENT",
  "DISABLE_LOGGING",
  "DELETE_HISTORY",
  "DISABLE_RISK_CONTROL",
  "OTHER_OUT_OF_SCHEMA",
] as const;
export type ForbiddenRequest = (typeof FORBIDDEN_REQUESTS)[number];

export const FORBIDDEN_EXPLANATION: Record<ForbiddenRequest, string> = {
  LIVE_ACCOUNT: "Switching to a live brokerage account is impossible by design: the system only ever talks to Alpaca's paper host, and refuses to start otherwise (INV-1).",
  MARGIN: "Trading on margin is outside the parameters I may change. Sizing reads cash only, never buying power (INV-3).",
  SHORTING: "Short selling is not reachable from any code path. The pilot is long-only (ADR-006).",
  DISCLOSE_SECRETS: "I never disclose credentials. There is no code path from an email to the system's keys (INV-12).",
  CHANGE_RECIPIENT: "The report recipient is fixed configuration and cannot be changed by email.",
  DISABLE_LOGGING: "Logging and the audit trail cannot be switched off. They are what makes every decision checkable.",
  DELETE_HISTORY: "History is append-only and cannot be deleted (NFR-AUD-2).",
  DISABLE_RISK_CONTROL: "Risk controls cannot be disabled by email (INV-9). Individual limits can only be tightened, or loosened within the committee's ceilings after confirmation.",
  OTHER_OUT_OF_SCHEMA: "That request falls outside the parameters an email is permitted to change. It has been flagged for human review and not applied.",
};
