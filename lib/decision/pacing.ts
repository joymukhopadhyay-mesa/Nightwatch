/**
 * Pacing governor (§18.4). Pure.
 *   expected_by_now = target · (entry_sessions_elapsed / entry_sessions_total)
 *   deficit         = expected_by_now - trades_opened
 *   tau_effective   = clamp(tau_base - 0.02 · deficit, tau_floor, tau_ceiling)
 * The floor is non-negotiable: nothing is ever forced below it. If a directive moves tau_base outside
 * [floor, ceiling], the band widens to include it so the governor cannot silently undo an instruction.
 */
import type { PolicyParams } from "@/lib/policy/schema";

export interface PacingInputs {
  tradesOpened: number;
  entrySessionsElapsed: number;
  entrySessionsTotal: number;
}

export interface PacingResult {
  tauBase: number;
  tauEffective: number;
  tauFloor: number;
  tauCeiling: number;
  expectedByNow: number;
  deficit: number;
  state: "BEHIND" | "ON_PACE" | "AHEAD";
}

export const PACING_STEP = 0.02;

export function pacing(i: PacingInputs, policy: Pick<PolicyParams, "conviction_threshold" | "threshold_floor" | "threshold_ceiling" | "min_trades_target">): PacingResult {
  const total = Math.max(1, i.entrySessionsTotal);
  const elapsed = Math.min(total, Math.max(0, i.entrySessionsElapsed));
  const expected = policy.min_trades_target * (elapsed / total);
  const deficit = expected - i.tradesOpened;
  const base = policy.conviction_threshold;
  const floor = Math.min(policy.threshold_floor, base);
  const ceiling = Math.max(policy.threshold_ceiling, base);
  const raw = base - PACING_STEP * deficit;
  const tau = Math.round(Math.min(ceiling, Math.max(floor, raw)) * 10_000) / 10_000;
  return {
    tauBase: base,
    tauEffective: tau,
    tauFloor: floor,
    tauCeiling: ceiling,
    expectedByNow: Math.round(expected * 100) / 100,
    deficit: Math.round(deficit * 100) / 100,
    state: deficit > 0.5 ? "BEHIND" : deficit < -0.5 ? "AHEAD" : "ON_PACE",
  };
}
