/**
 * Conviction scoring (§18). Pure.
 *   score = E^0.30 · C^0.25 · S^0.20 · F^0.10 · N^0.10 · L^0.05
 * A weighted GEOMETRIC mean: a near-zero factor (stale, distrusted, duplicate) cannot be averaged away.
 */
import { eventPrior, type Direction, type Magnitude } from "@/lib/decision/taxonomy";
import type { PolicyParams } from "@/lib/policy/schema";

export interface AnalysisLike {
  event_type: string;
  direction: Direction | string;
  confidence: number;
  magnitude_band: Magnitude | string;
  materiality: number | null;
  is_company_specific: boolean | null;
  already_priced_in: boolean | null;
}

export type PreconditionCode =
  | "NOT_MATERIAL"
  | "UNCLEAR_DIRECTION"
  | "DIRECTION_NOT_ACTIONABLE"
  | "EVENT_NOT_ACTIONABLE"
  | "LOW_CONFIDENCE"
  | "ALREADY_PRICED_IN"
  | "NOT_COMPANY_SPECIFIC"
  | "IMMATERIAL"
  | "STALE_NEWS";

/** §18.1 hard preconditions. Returns every failure (first = primary reason); empty = may be scored. */
export function checkPreconditions(a: AnalysisLike, ageMinutes: number, policy: PolicyParams, opts: { isBroadEtf?: boolean } = {}): PreconditionCode[] {
  const out: PreconditionCode[] = [];
  if (a.event_type === "OTHER") out.push("NOT_MATERIAL");
  if (a.direction === "UNCLEAR") out.push("UNCLEAR_DIRECTION");
  else if (a.direction !== "BULLISH") out.push("DIRECTION_NOT_ACTIONABLE");
  if (a.event_type !== "OTHER") {
    const allowed = policy.allowed_event_types;
    if (eventPrior(a.event_type) <= 0 || (allowed && !allowed.includes(a.event_type))) out.push("EVENT_NOT_ACTIONABLE");
  }
  if (!(a.confidence >= policy.min_model_confidence)) out.push("LOW_CONFIDENCE");
  if (a.already_priced_in === true) out.push("ALREADY_PRICED_IN");
  if (a.is_company_specific !== true && !opts.isBroadEtf) out.push("NOT_COMPANY_SPECIFIC");
  if (a.magnitude_band === "NEGLIGIBLE") out.push("IMMATERIAL");
  if (!(ageMinutes <= policy.freshness_horizon_minutes)) out.push("STALE_NEWS");
  return out;
}

export interface LiquidityInputs {
  lastPrice: number | null;
  avgVolume20d: number | null;
  spreadBps: number | null;
  resolutionConf: number | null;
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** L: 0.70-1.00 from price, average volume, spread and entity-resolution confidence. */
export function liquidityFactor(i: LiquidityInputs): number {
  const vol = i.avgVolume20d && i.avgVolume20d > 0 ? clamp01(Math.log10(i.avgVolume20d / 1e6) / Math.log10(20)) : 0;
  const spread = i.spreadBps === null || i.spreadBps === undefined ? 0.5 : 1 - clamp01(i.spreadBps / 50);
  const price = i.lastPrice ? clamp01((i.lastPrice - 5) / 15) : 0;
  const res = clamp01(i.resolutionConf ?? 0.5);
  const q = (vol + spread + price + res) / 4;
  return round4(0.7 + 0.3 * q);
}

/** F = exp(-age_minutes / 90) */
export function freshnessFactor(ageMinutes: number): number {
  return round4(Math.exp(-Math.max(0, ageMinutes) / 90));
}

/** N: 1.00 first thesis on (symbol,event) in the dedupe window, 0.35 second, 0.00 third or later. */
export function noveltyFactor(priorTheses: number): number {
  return priorTheses <= 0 ? 1 : priorTheses === 1 ? 0.35 : 0;
}

export interface ScoreInputs {
  analysis: AnalysisLike;
  ageMinutes: number;
  sourceTrust: number[]; // posterior means of all contributing sources
  priorTheses: number;
  liquidity: LiquidityInputs;
}

export interface ScoreBreakdown {
  E: number;
  C: number;
  S: number;
  F: number;
  N: number;
  L: number;
  weights: PolicyParams["score_weights"];
  score: number;
  tau_effective?: number;
}

export function scoreCandidate(i: ScoreInputs, weights: PolicyParams["score_weights"]): ScoreBreakdown {
  const E = eventPrior(i.analysis.event_type);
  const C = round4(clamp01(i.analysis.confidence) * clamp01(i.analysis.materiality ?? 0));
  const S = round4(i.sourceTrust.length ? Math.max(...i.sourceTrust.map(clamp01)) : 0);
  const F = freshnessFactor(i.ageMinutes);
  const N = noveltyFactor(i.priorTheses);
  const L = liquidityFactor(i.liquidity);
  return { E, C, S, F, N, L, weights, score: combine({ E, C, S, F, N, L }, weights) };
}

export function combine(f: { E: number; C: number; S: number; F: number; N: number; L: number }, w: PolicyParams["score_weights"]): number {
  const factors: [number, number][] = [
    [f.E, w.E],
    [f.C, w.C],
    [f.S, w.S],
    [f.F, w.F],
    [f.N, w.N],
    [f.L, w.L],
  ];
  let s = 1;
  for (const [x, wt] of factors) {
    if (wt === 0) continue;
    if (x <= 0) return 0;
    s *= Math.pow(x, wt);
  }
  return round4(s);
}

export function round4(x: number): number {
  return Math.round(x * 10_000) / 10_000;
}

/** Rank candidates when capacity is constrained: highest conviction first, then fresher, then id for determinism. */
export function rankCandidates<T extends { score: number; ageMinutes: number; id: string }>(cs: T[]): T[] {
  return [...cs].sort((a, b) => b.score - a.score || a.ageMinutes - b.ageMinutes || (a.id < b.id ? -1 : 1));
}
