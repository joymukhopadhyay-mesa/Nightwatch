/**
 * Position sizing (§20). Pure, no I/O.
 *  1. Conviction scaling:  norm = clamp((score − τ)/(1 − τ), 0, 1);  target = base · (0.60 + 0.40·norm)
 *  2. Headroom: every constraint can only REDUCE the size. Cash headroom uses account.cash -- NEVER buying_power.
 *  3. Discretisation: whole shares, marketable limit = min(ask, last·(1 + buffer)).
 *  4. Post-rounding re-verification: the only acceptable rounding error is one that makes the position smaller.
 */
import type { PolicyParams } from "@/lib/policy/schema";
import { HARD_LIMITS } from "@/lib/policy/schema";

export interface SizingInputs {
  score: number;
  tauEffective: number;
  equity: number;
  cash: number;
  /** Deliberately accepted and deliberately ignored: proves margin is never used (RG-04). */
  buyingPower?: number;
  existingPositionValue: number;
  sectorValue: number;
  lastPrice: number;
  ask: number | null;
  policy: Pick<PolicyParams, "base_position_pct" | "position_cap_eval_pct" | "cash_floor_pct" | "sector_cap_pct" | "limit_buffer_bps" | "take_profit_pct" | "stop_loss_pct">;
}

export type Binding = "TARGET" | "POSITION_CAP" | "CASH_FLOOR" | "SECTOR_CAP";

export interface SizingResult {
  ok: boolean;
  reason: "MIN_QTY" | "POSITION_CAP" | "CASH_FLOOR" | "INVALID_INPUT" | null;
  norm: number;
  targetPct: number;
  targetNotional: number;
  capHeadroom: number;
  cashHeadroom: number;
  sectorHeadroom: number;
  notional: number;
  binding: Binding;
  limitPrice: number;
  qty: number;
  actualNotional: number;
  actualPct: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  basis: "cash";
}

const cents = (x: number) => Math.round(x * 100) / 100;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

export function marketableLimit(lastPrice: number, ask: number | null, bufferBps: number): number {
  const capped = lastPrice * (1 + bufferBps / 10_000);
  const raw = ask !== null && ask > 0 ? Math.min(ask, capped) : capped;
  return cents(raw);
}

/** §20.1 step 4 -- exported so it can be tested in isolation and re-run by the order adapter. */
export function verifyPostRounding(
  qty: number,
  limitPrice: number,
  a: { equity: number; cash: number; existingPositionValue: number; capEvalPct: number; cashFloorPct: number },
): { ok: true } | { ok: false; reason: "POSITION_CAP" | "CASH_FLOOR" | "MIN_QTY" } {
  if (!Number.isInteger(qty) || qty < 1) return { ok: false, reason: "MIN_QTY" };
  const notional = qty * limitPrice;
  const capEval = Math.min(a.capEvalPct, HARD_LIMITS.MAX_POSITION_PCT - HARD_LIMITS.POSITION_BUFFER_PCT);
  if (a.existingPositionValue + notional > capEval * a.equity + 1e-9) return { ok: false, reason: "POSITION_CAP" };
  if (a.cash - notional < a.cashFloorPct * a.equity - 1e-9) return { ok: false, reason: "CASH_FLOOR" };
  return { ok: true };
}

export function sizePosition(i: SizingInputs): SizingResult {
  const p = i.policy;
  const empty = (reason: SizingResult["reason"]): SizingResult => ({
    ok: false, reason, norm: 0, targetPct: 0, targetNotional: 0, capHeadroom: 0, cashHeadroom: 0, sectorHeadroom: 0,
    notional: 0, binding: "TARGET", limitPrice: 0, qty: 0, actualNotional: 0, actualPct: 0, takeProfitPrice: 0, stopLossPrice: 0, basis: "cash",
  });
  if (![i.score, i.tauEffective, i.equity, i.cash, i.lastPrice].every(Number.isFinite) || i.equity <= 0 || i.lastPrice <= 0 || i.tauEffective >= 1) {
    return empty("INVALID_INPUT");
  }

  // 1 -- conviction scaling
  const norm = r6(Math.min(1, Math.max(0, (i.score - i.tauEffective) / (1 - i.tauEffective))));
  const targetPct = r6(p.base_position_pct * (0.6 + 0.4 * norm));
  const targetNotional = cents(targetPct * i.equity);

  // 2 -- headroom (cash, never buying_power)
  const capEval = Math.min(p.position_cap_eval_pct, HARD_LIMITS.MAX_POSITION_PCT - HARD_LIMITS.POSITION_BUFFER_PCT);
  const capHeadroom = cents(capEval * i.equity - i.existingPositionValue);
  const cashHeadroom = cents(i.cash - p.cash_floor_pct * i.equity);
  const sectorHeadroom = cents(p.sector_cap_pct * i.equity - i.sectorValue);
  const options: [Binding, number][] = [
    ["TARGET", targetNotional],
    ["POSITION_CAP", capHeadroom],
    ["CASH_FLOOR", cashHeadroom],
    ["SECTOR_CAP", sectorHeadroom],
  ];
  let [binding, notional] = options[0]!;
  for (const [b, v] of options) if (v < notional) [binding, notional] = [b, v];
  notional = Math.max(0, notional);

  // 3 -- discretisation
  const limitPrice = marketableLimit(i.lastPrice, i.ask, p.limit_buffer_bps);
  const qty = Math.max(0, Math.floor(notional / limitPrice));
  const actualNotional = cents(qty * limitPrice);
  const base: SizingResult = {
    ok: false, reason: null, norm, targetPct, targetNotional, capHeadroom, cashHeadroom, sectorHeadroom, notional: cents(notional), binding,
    limitPrice, qty, actualNotional, actualPct: r6(actualNotional / i.equity),
    takeProfitPrice: cents(limitPrice * (1 + p.take_profit_pct)), stopLossPrice: cents(limitPrice * (1 - p.stop_loss_pct)), basis: "cash",
  };

  // 4 -- post-rounding re-verification
  const v = verifyPostRounding(qty, limitPrice, { equity: i.equity, cash: i.cash, existingPositionValue: i.existingPositionValue, capEvalPct: capEval, cashFloorPct: p.cash_floor_pct });
  if (!v.ok) return { ...base, reason: v.reason };
  return { ...base, ok: true };
}
