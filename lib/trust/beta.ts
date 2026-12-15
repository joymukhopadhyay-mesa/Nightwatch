/**
 * Source trust as a Beta-Bernoulli posterior (§17, ADR-009). Pure.
 *   S = α / (α + β)            σ = sqrt( αβ / ((α+β)² (α+β+1)) )
 *   r = clamp(0.5 + pnl_pct / (2·τ), 0, 1)   τ = take-profit pct
 *   α ← α + w·r,  β ← β + w·(1 − r)            (once per (trade, contributing source))
 *   daily forgetting toward the prior: α ← α₀ + λ(α − α₀), β ← β₀ + λ(β − β₀), λ = 0.97
 */

export type Tier = "REGULATORY" | "PRIMARY_WIRE" | "MEDIA" | "AGGREGATOR" | "SCHEDULED" | "UNKNOWN";

export const TIER_PRIORS: Record<Tier, { alpha: number; beta: number }> = {
  REGULATORY: { alpha: 9, beta: 1 },
  PRIMARY_WIRE: { alpha: 7, beta: 3 },
  MEDIA: { alpha: 6, beta: 4 },
  AGGREGATOR: { alpha: 5, beta: 5 },
  SCHEDULED: { alpha: 8, beta: 2 },
  UNKNOWN: { alpha: 3, beta: 7 },
};

export function priorFor(tier: string): { alpha: number; beta: number } {
  return TIER_PRIORS[(tier as Tier) in TIER_PRIORS ? (tier as Tier) : "UNKNOWN"];
}

export interface BetaState {
  alpha: number;
  beta: number;
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

export function mean(s: BetaState): number {
  return r4(s.alpha / (s.alpha + s.beta));
}

export function sigma(s: BetaState): number {
  const n = s.alpha + s.beta;
  return r4(Math.sqrt((s.alpha * s.beta) / (n * n * (n + 1))));
}

/** Graded reward: +τ or better = 1, 0% = 0.5, −τ or worse = 0. */
export function reward(pnlPct: number, takeProfitPct = 0.05): number {
  const tau = takeProfitPct > 0 ? takeProfitPct : 0.05;
  return r4(Math.min(1, Math.max(0, 0.5 + pnlPct / (2 * tau))));
}

/** UNRESOLVED outcomes (cut short by END_OF_PILOT) get half weight: the system ended it, the thesis did not fail. */
export function outcomeWeight(label: OutcomeLabel): number {
  return label === "UNRESOLVED" ? 0.5 : 1;
}

export function update(s: BetaState, r: number, weight = 1): BetaState {
  const rr = Math.min(1, Math.max(0, r));
  return { alpha: r4(s.alpha + weight * rr), beta: r4(s.beta + weight * (1 - rr)) };
}

export const FORGETTING_LAMBDA = 0.97;

export function decay(s: BetaState, prior: BetaState, lambda = FORGETTING_LAMBDA): BetaState {
  return { alpha: r4(prior.alpha + lambda * (s.alpha - prior.alpha)), beta: r4(prior.beta + lambda * (s.beta - prior.beta)) };
}

/** §17.5: n ≥ 5 attributed observations and posterior below 0.35 -> auto-suspend (flag, reversible). */
export function shouldSuspend(s: BetaState, observations: number, minObs = 5, floor = 0.35): boolean {
  return observations >= minObs && mean(s) < floor;
}

// ---------------------------------------------------------------- outcomes (§23.2-23.3)

export type OutcomeLabel = "WIN" | "LOSS" | "FLAT" | "UNRESOLVED";

export function realisedPnl(entryFill: number, exitFill: number, qty: number): { usd: number; pct: number } {
  return { usd: Math.round((exitFill - entryFill) * qty * 100) / 100, pct: Math.round(((exitFill - entryFill) / entryFill) * 100_000) / 100_000 };
}

export function labelOutcome(pnlPct: number, exitReason: string | null, holdingSessions: number, maxHold: number): OutcomeLabel {
  if (exitReason === "END_OF_PILOT" && holdingSessions < maxHold && Math.abs(pnlPct) <= 0.0025) return "UNRESOLVED";
  if (exitReason === "END_OF_PILOT" && holdingSessions < maxHold) {
    // Cut short by the window, but it still moved decisively: label by the move, learn at half weight.
    return pnlPct > 0.0025 ? "WIN" : pnlPct < -0.0025 ? "LOSS" : "UNRESOLVED";
  }
  if (pnlPct > 0.0025) return "WIN";
  if (pnlPct < -0.0025) return "LOSS";
  return "FLAT";
}

/** Whether the original thesis proved out: direction right and not stopped out. */
export function thesisProvedOut(pnlPct: number, exitReason: string | null): boolean {
  if (exitReason === "STOP_LOSS" || exitReason === "THESIS_INVALIDATED") return false;
  return pnlPct > 0.0025;
}
