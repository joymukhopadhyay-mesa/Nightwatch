/** Closed event taxonomy with prior strengths E (§16.2). The system's stated beliefs, visible on /ops. */

export const EVENT_TYPES = [
  "EARNINGS_BEAT_RAISE",
  "EARNINGS_MISS_CUT",
  "GUIDANCE_RAISE",
  "MA_TARGET",
  "MA_ACQUIRER",
  "REGULATORY_APPROVAL",
  "REGULATORY_REJECTION",
  "MAJOR_CONTRACT",
  "ANALYST_UPGRADE",
  "ANALYST_DOWNGRADE",
  "INDEX_INCLUSION",
  "BUYBACK_DIVIDEND",
  "EQUITY_OFFERING",
  "LEGAL_ACTION",
  "EXEC_DEPARTURE",
  "SHORT_SELLER_REPORT",
  "PARTNERSHIP",
  "MACRO_RELEASE",
  "OTHER",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const DIRECTIONS = ["BULLISH", "BEARISH", "NEUTRAL", "UNCLEAR"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const MAGNITUDES = ["NEGLIGIBLE", "SMALL", "MODERATE", "LARGE"] as const;
export type Magnitude = (typeof MAGNITUDES)[number];

export interface EventPrior {
  typical: "BULLISH" | "BEARISH" | "MIXED" | "INDEX" | "NONE";
  prior: number;
  horizon: string;
  label: string;
}

export const TAXONOMY: Record<EventType, EventPrior> = {
  EARNINGS_BEAT_RAISE: { typical: "BULLISH", prior: 0.8, horizon: "1-3 d", label: "earnings beat and raise" },
  EARNINGS_MISS_CUT: { typical: "BEARISH", prior: 0.8, horizon: "1-3 d", label: "earnings miss / guidance cut" },
  GUIDANCE_RAISE: { typical: "BULLISH", prior: 0.75, horizon: "1-3 d", label: "guidance raise" },
  MA_TARGET: { typical: "BULLISH", prior: 0.85, horizon: "immediate", label: "acquisition target" },
  MA_ACQUIRER: { typical: "MIXED", prior: 0.45, horizon: "1-3 d", label: "acquirer in a deal" },
  REGULATORY_APPROVAL: { typical: "BULLISH", prior: 0.8, horizon: "1-2 d", label: "regulatory approval" },
  REGULATORY_REJECTION: { typical: "BEARISH", prior: 0.8, horizon: "1-2 d", label: "regulatory rejection" },
  MAJOR_CONTRACT: { typical: "BULLISH", prior: 0.6, horizon: "1-3 d", label: "major contract" },
  ANALYST_UPGRADE: { typical: "MIXED", prior: 0.35, horizon: "<1 d", label: "analyst upgrade" },
  ANALYST_DOWNGRADE: { typical: "MIXED", prior: 0.35, horizon: "<1 d", label: "analyst downgrade" },
  INDEX_INCLUSION: { typical: "BULLISH", prior: 0.7, horizon: "1-3 d", label: "index inclusion" },
  BUYBACK_DIVIDEND: { typical: "BULLISH", prior: 0.55, horizon: "1-3 d", label: "buyback or dividend" },
  EQUITY_OFFERING: { typical: "BEARISH", prior: 0.7, horizon: "1-2 d", label: "equity offering" },
  LEGAL_ACTION: { typical: "BEARISH", prior: 0.55, horizon: "1-3 d", label: "legal action" },
  EXEC_DEPARTURE: { typical: "BEARISH", prior: 0.45, horizon: "1-2 d", label: "executive departure" },
  SHORT_SELLER_REPORT: { typical: "BEARISH", prior: 0.6, horizon: "1-3 d", label: "short-seller report" },
  PARTNERSHIP: { typical: "BULLISH", prior: 0.45, horizon: "1-2 d", label: "partnership" },
  MACRO_RELEASE: { typical: "INDEX", prior: 0.4, horizon: "<1 d", label: "macro release" },
  OTHER: { typical: "NONE", prior: 0, horizon: "--", label: "not material" },
};

export function eventPrior(t: string): number {
  return (TAXONOMY as Record<string, EventPrior | undefined>)[t]?.prior ?? 0;
}

export function isEventType(t: unknown): t is EventType {
  return typeof t === "string" && (EVENT_TYPES as readonly string[]).includes(t);
}

export function eventLabel(t: string): string {
  return (TAXONOMY as Record<string, EventPrior | undefined>)[t]?.label ?? t.toLowerCase().replace(/_/g, " ");
}

/** Fixed sector list (§25.2 blocked_sectors). */
export const SECTORS = [
  "Technology",
  "Healthcare",
  "Financials",
  "Consumer Discretionary",
  "Consumer Staples",
  "Industrials",
  "Energy",
  "Materials",
  "Utilities",
  "Real Estate",
  "Communication Services",
  "Broad Market ETF",
] as const;
export type Sector = (typeof SECTORS)[number];
