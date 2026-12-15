/**
 * Exit decisions (§22). Pure. The broker owns TAKE_PROFIT / STOP_LOSS via the attached bracket;
 * this decides the system-owned exits: END_OF_PILOT, DEADLINE, THESIS_INVALIDATED, DIRECTIVE, RISK_TRIM.
 */
import type { PolicyParams } from "@/lib/policy/schema";
import { HARD_LIMITS } from "@/lib/policy/schema";

export type ExitReason = "TAKE_PROFIT" | "STOP_LOSS" | "DEADLINE" | "THESIS_INVALIDATED" | "END_OF_PILOT" | "RISK_TRIM" | "DIRECTIVE" | "CLOSED_EXTERNALLY";

/** Minutes before the close in which deadline exits and the final flatten fire (the 15:45 ET sweep). */
export const PRE_CLOSE_WINDOW_MIN = 20;

export interface ContradictingNews {
  newsId: string;
  direction: string;
  confidence: number;
  matchesInvalidation: boolean;
}

export interface ExitInputs {
  symbol: string;
  sector: string;
  plannedExitDate: string;
  /** Deadline recomputed under the CURRENT policy hold (a directive may shorten it, never extend it). */
  recomputedExitDate: string;
  tradingDate: string;
  pilotEndDate: string;
  minutesToClose: number | null;
  marketOpen: boolean;
  positionValue: number;
  equity: number;
  contradicting: ContradictingNews[];
  policy: Pick<PolicyParams, "blocked_tickers" | "blocked_sectors" | "thesis_invalidation_confidence" | "position_cap_eval_pct" | "max_position_pct">;
}

export interface ExitDecision {
  reason: ExitReason;
  /** "ALL" or a share-value amount to sell (RISK_TRIM sells only the excess). */
  sellValue: "ALL" | number;
  triggerNewsId?: string;
  detail: string;
}

export function decideExit(i: ExitInputs): ExitDecision | null {
  if (!i.marketOpen) return null;
  const preClose = i.minutesToClose !== null && i.minutesToClose <= PRE_CLOSE_WINDOW_MIN;
  const deadline = i.recomputedExitDate < i.plannedExitDate ? i.recomputedExitDate : i.plannedExitDate;

  if (i.tradingDate >= i.pilotEndDate && preClose) {
    return { reason: "END_OF_PILOT", sellValue: "ALL", detail: "Final pilot session: the book is flattened before the close (INV-6)." };
  }
  if (i.tradingDate >= deadline && preClose) {
    return { reason: "DEADLINE", sellValue: "ALL", detail: `Reached its three-trading-day deadline (${deadline}) (INV-5).` };
  }
  const contra = i.contradicting.find((n) => n.direction === "BEARISH" && (n.confidence >= i.policy.thesis_invalidation_confidence || n.matchesInvalidation));
  if (contra) {
    return { reason: "THESIS_INVALIDATED", sellValue: "ALL", triggerNewsId: contra.newsId, detail: `Contradicting news (confidence ${contra.confidence.toFixed(2)}) invalidated the thesis.` };
  }
  if (i.policy.blocked_tickers.map((t) => t.toUpperCase()).includes(i.symbol.toUpperCase()) || i.policy.blocked_sectors.includes(i.sector)) {
    return { reason: "DIRECTIVE", sellValue: "ALL", detail: "A directive blocked this ticker or sector while it was held." };
  }
  if (i.tradingDate >= deadline && i.recomputedExitDate < i.plannedExitDate) {
    return { reason: "DIRECTIVE", sellValue: "ALL", detail: `A directive shortened the hold period; new deadline ${i.recomputedExitDate}.` };
  }
  const cap = Math.min(i.policy.max_position_pct, HARD_LIMITS.MAX_POSITION_PCT) * i.equity;
  if (i.positionValue > cap) {
    const target = Math.min(i.policy.position_cap_eval_pct, HARD_LIMITS.MAX_POSITION_PCT - HARD_LIMITS.POSITION_BUFFER_PCT) * i.equity;
    return { reason: "RISK_TRIM", sellValue: Math.round((i.positionValue - target) * 100) / 100, detail: "Price drift pushed the position above the cap; trimming the excess (INV-2)." };
  }
  return null;
}
