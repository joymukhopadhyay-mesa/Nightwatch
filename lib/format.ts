/** Display formatting. Numbers are always rendered with tabular figures by the CSS; these helpers fix precision and sign. */
import { ET, IST, hhmm, shortDay } from "@/lib/time";

export const usd = (x: number | null | undefined, dp = 2) =>
  x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
export const usdSigned = (x: number | null | undefined, dp = 2) => (x === null || x === undefined ? "—" : `${x > 0 ? "+" : ""}${usd(x, dp)}`);
export const pct = (x: number | null | undefined, dp = 1) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(dp)}%`);
export const pctSigned = (x: number | null | undefined, dp = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(dp)}%`);
export const num = (x: number | null | undefined, dp = 0) => (x === null || x === undefined ? "—" : x.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }));
export const price = (x: number | null | undefined) => usd(x, 2);

export const ist = (d: Date) => hhmm(d, IST);
export const et = (d: Date) => hhmm(d, ET);
export const day = (d: Date) => shortDay(d, ET);

export function ago(from: Date, now: Date): string {
  const m = Math.round((now.getTime() - from.getTime()) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const REASONS: Record<string, string> = {
  BELOW_THRESHOLD: "below the bar",
  LOW_CONFIDENCE: "low model confidence",
  NOT_MATERIAL: "not material",
  IMMATERIAL: "not material",
  UNCLEAR_DIRECTION: "direction unclear",
  DIRECTION_NOT_ACTIONABLE: "not a long-side signal",
  EVENT_NOT_ACTIONABLE: "event type not tradable",
  STALE_NEWS: "news too old",
  ALREADY_PRICED_IN: "already priced in",
  NOT_COMPANY_SPECIFIC: "not company-specific",
  STALE: "news too old",
  EVENT_NOT_ALLOWED: "event type not allowed",
  POSITION_CAP: "position cap",
  CASH_FLOOR: "cash floor",
  NO_MARGIN: "would need margin",
  MAX_CONCURRENT: "too many open positions",
  SECTOR_CAP: "sector cap or blocked sector",
  NO_PYRAMIDING: "already held",
  ASSET_TRADABLE: "not tradable",
  MIN_PRICE: "price under $5",
  MIN_LIQUIDITY: "too illiquid",
  INSTRUMENT_TYPE: "leveraged or inverse product",
  INSTRUMENT_EXCLUDED: "leveraged or inverse product",
  DRAWDOWN_BREAKER: "loss limit tripped",
  KILL_SWITCH: "trading paused",
  ENTRY_WINDOW: "outside entry window",
  MIN_QTY: "too small to buy one share",
  FINAL_DAY: "no entries on the last day",
  NOT_HALTED: "halted or no quote",
  DAILY_TRADE_LIMIT: "daily trade limit",
  THESIS_REQUIRED: "no written thesis",
  GATE_ERROR: "risk check failed safe",
  NO_QUOTE: "no quote",
};
export const reasonLabel = (r: string | null | undefined) => (r ? (REASONS[r] ?? r.toLowerCase().replace(/_/g, " ")) : "—");

const EXITS: Record<string, string> = {
  TAKE_PROFIT: "take-profit hit",
  STOP_LOSS: "stop-loss hit",
  DEADLINE: "3-day limit reached",
  THESIS_INVALIDATED: "thesis invalidated",
  END_OF_PILOT: "pilot ended",
  RISK_TRIM: "trimmed to the cap",
  DIRECTIVE: "committee instruction",
  CLOSED_EXTERNALLY: "closed outside the system",
};
export const exitLabel = (r: string | null | undefined) => (r ? (EXITS[r] ?? r.toLowerCase().replace(/_/g, " ")) : "—");

export const eventLabel = (e: string) => e.toLowerCase().replace(/_/g, " ");

/** Direction of a signed figure, for colouring gains and losses (the sign itself is always printed too). */
export const signOf = (x: number | null | undefined, eps = 1e-9): "up" | "down" | "flat" =>
  x === null || x === undefined || !Number.isFinite(x) || Math.abs(x) < eps ? "flat" : x > 0 ? "up" : "down";
