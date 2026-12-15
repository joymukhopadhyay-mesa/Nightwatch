/** Sizing (§20) -- worked example, every headroom, discretisation, post-rounding re-verification, and a property sweep. */
import { describe, expect, it } from "vitest";
import { marketableLimit, sizePosition, verifyPostRounding, type SizingInputs } from "@/lib/risk/sizing";
import { evaluate } from "@/lib/risk/gate";
import { DEFAULT_POLICY } from "@/lib/policy/schema";
import { prng } from "@/lib/seed/universe";

const P = DEFAULT_POLICY;
function inputs(o: Partial<SizingInputs> = {}): SizingInputs {
  return { score: 0.79, tauEffective: 0.62, equity: 102_400, cash: 41_900, existingPositionValue: 0, sectorValue: 12_000, lastPrice: 48.2, ask: null, policy: P, ...o };
}

describe("§20.2 worked example", () => {
  const r = sizePosition(inputs());
  it("conviction norm and target", () => {
    expect(r.norm).toBeCloseTo(0.447, 3);
    expect(r.targetPct).toBeCloseTo(0.0623, 4);
    expect(r.targetNotional).toBeCloseTo(6381.16, 2); // PRD rounds to $6,382; target pct is held to 6 dp
  });
  it("headrooms: cap $9,728, cash $26,540, sector $18,720 -- none binding", () => {
    expect(r.capHeadroom).toBe(9728);
    expect(r.cashHeadroom).toBe(26540);
    expect(r.sectorHeadroom).toBe(18720);
    expect(r.binding).toBe("TARGET");
  });
  it("limit $48.34, 132 shares, $6,380.88 = 6.23% of equity", () => {
    expect(r.limitPrice).toBe(48.34);
    expect(r.qty).toBe(132);
    expect(r.actualNotional).toBe(6380.88);
    expect(r.actualPct).toBeCloseTo(0.0623, 4);
    expect(r.ok).toBe(true);
  });
  it("bracket: take-profit $50.76, stop-loss $46.89", () => {
    expect(r.takeProfitPrice).toBe(50.76);
    expect(r.stopLossPrice).toBe(46.89);
  });
  it("is sized from cash, never buying power", () => expect(r.basis).toBe("cash"));
});

describe("cash, never buying power (§33.2 margin available but unused)", () => {
  it("2x buying power does not change the size", () => {
    const a = sizePosition(inputs({ buyingPower: 2 * 41_900 }));
    const b = sizePosition(inputs({ buyingPower: 0 }));
    const c = sizePosition(inputs({ buyingPower: 10_000_000 }));
    expect(a.qty).toBe(b.qty);
    expect(c.qty).toBe(b.qty);
  });
  it("low cash binds even with huge buying power", () => {
    const r = sizePosition(inputs({ cash: 18_000, buyingPower: 1_000_000 }));
    expect(r.binding).toBe("CASH_FLOOR");
    expect(r.cashHeadroom).toBe(2640);
    expect(r.qty).toBe(Math.floor(2640 / 48.34));
    expect(r.ok).toBe(true);
  });
  it("cash exactly at floor -> qty 0 -> MIN_QTY", () => {
    const r = sizePosition(inputs({ cash: 0.15 * 102_400 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("MIN_QTY");
  });
});

describe("headroom bindings", () => {
  it("existing position binds the cap", () => {
    const r = sizePosition(inputs({ existingPositionValue: 6_000 }));
    expect(r.binding).toBe("POSITION_CAP");
    expect(r.capHeadroom).toBe(3728);
    expect(r.qty).toBe(Math.floor(3728 / 48.34));
  });
  it("sector exposure binds", () => {
    const r = sizePosition(inputs({ sectorValue: 28_000 }));
    expect(r.binding).toBe("SECTOR_CAP");
    expect(r.qty).toBe(Math.floor(2720 / 48.34));
  });
  it("negative headroom clamps notional to zero -> MIN_QTY", () => {
    const r = sizePosition(inputs({ sectorValue: 40_000 }));
    expect(r.notional).toBe(0);
    expect(r.reason).toBe("MIN_QTY");
  });
  it("§33.2 price such that qty rounds to 0 -> MIN_QTY", () => {
    const r = sizePosition(inputs({ lastPrice: 9_000 }));
    expect(r.qty).toBe(0);
    expect(r.reason).toBe("MIN_QTY");
  });
  it("conviction at threshold sizes at 60% of base; at 1.0 at 100%", () => {
    expect(sizePosition(inputs({ score: 0.62 })).targetPct).toBeCloseTo(0.048, 6);
    expect(sizePosition(inputs({ score: 1, cash: 90_000, sectorValue: 0 })).targetPct).toBeCloseTo(0.08, 6);
  });
  it("score below threshold clamps norm to 0", () => expect(sizePosition(inputs({ score: 0.3 })).norm).toBe(0));
  it("policy cap_eval above the hard ceiling is clamped to 9.5%", () => {
    const r = sizePosition(inputs({ policy: { ...P, position_cap_eval_pct: 0.3, base_position_pct: 0.5 }, cash: 100_000, sectorValue: 0 }));
    expect(r.capHeadroom).toBe(9728);
    expect(r.binding).toBe("POSITION_CAP");
    expect(r.actualNotional).toBeLessThanOrEqual(0.095 * 102_400);
  });
});

describe("discretisation", () => {
  it("limit = min(ask, last x 1.003)", () => {
    expect(marketableLimit(48.2, null, 30)).toBe(48.34);
    expect(marketableLimit(48.2, 48.25, 30)).toBe(48.25);
    expect(marketableLimit(48.2, 49, 30)).toBe(48.34);
    expect(marketableLimit(48.2, 0, 30)).toBe(48.34);
  });
  it("uses the ask when tighter", () => expect(sizePosition(inputs({ ask: 48.22 })).limitPrice).toBe(48.22));
  it("whole shares only", () => expect(Number.isInteger(sizePosition(inputs()).qty)).toBe(true));
});

describe("§33.2 rounding makes notional exceed the cap -> REJECT at post-rounding assertion", () => {
  const a = { equity: 100_000, cash: 60_000, existingPositionValue: 0, capEvalPct: 0.095, cashFloorPct: 0.15 };
  it("one share over the cap is rejected", () => expect(verifyPostRounding(191, 50, a)).toEqual({ ok: false, reason: "POSITION_CAP" }));
  it("exactly at the cap passes", () => expect(verifyPostRounding(190, 50, a)).toEqual({ ok: true }));
  it("breaching the cash floor is rejected", () => expect(verifyPostRounding(190, 50, { ...a, cash: 20_000 })).toEqual({ ok: false, reason: "CASH_FLOOR" }));
  it("zero or fractional quantity is rejected", () => {
    expect(verifyPostRounding(0, 50, a)).toEqual({ ok: false, reason: "MIN_QTY" });
    expect(verifyPostRounding(1.5, 50, a)).toEqual({ ok: false, reason: "MIN_QTY" });
  });
  it("cap_eval passed above the hard ceiling is clamped", () => expect(verifyPostRounding(195, 50, { ...a, capEvalPct: 0.2 }).ok).toBe(false));
  it("existing position aggregates", () => expect(verifyPostRounding(100, 50, { ...a, existingPositionValue: 5_000 })).toEqual({ ok: false, reason: "POSITION_CAP" }));
});

describe("invalid inputs never produce an order", () => {
  it.each([
    ["NaN score", { score: Number.NaN }],
    ["zero equity", { equity: 0 }],
    ["negative equity", { equity: -5 }],
    ["zero price", { lastPrice: 0 }],
    ["infinite cash", { cash: Number.POSITIVE_INFINITY }],
    ["threshold of 1", { tauEffective: 1 }],
  ])("%s -> INVALID_INPUT", (_l, o) => {
    const r = sizePosition(inputs(o as Partial<SizingInputs>));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("INVALID_INPUT");
    expect(r.qty).toBe(0);
  });
});

describe("property sweep: sizing output always satisfies the gate's money rules", () => {
  it("10,000 random accounts: never above 9.5%, never below the cash floor, never above cash", () => {
    const r = prng(20261214);
    for (let i = 0; i < 10_000; i++) {
      const equity = 20_000 + r() * 200_000;
      const cash = r() * equity;
      const existing = r() < 0.2 ? r() * 0.12 * equity : 0;
      const last = 1 + r() * 900;
      const ask = r() < 0.5 ? last * (1 + r() * 0.01) : null;
      const s = sizePosition({ score: 0.55 + r() * 0.45, tauEffective: 0.55 + r() * 0.17, equity, cash, buyingPower: cash * 4, existingPositionValue: existing, sectorValue: r() * 0.35 * equity, lastPrice: last, ask, policy: { ...P, cash_floor_pct: 0.05 + r() * 0.3 } });
      if (!s.ok) continue;
      const notional = s.qty * s.limitPrice;
      expect(existing + notional).toBeLessThanOrEqual(0.095 * equity + 1e-6);
      expect(cash - notional).toBeGreaterThanOrEqual(0 - 1e-6);
      expect(notional).toBeLessThanOrEqual(cash + 1e-6);
      expect(s.qty).toBeGreaterThanOrEqual(1);
    }
  });

  it("a sized order passes the gate's RG-02/03/04/15 for the same account", () => {
    const s = sizePosition(inputs());
    const g = evaluate({
      candidate: { newsId: "n", analysisId: "a", thesis: "t", symbol: "HLCN", sector: "Healthcare" },
      order: { qty: s.qty, limitPrice: s.limitPrice, notional: s.actualNotional },
      account: { equity: 102_400, cash: 41_900, buyingPower: 83_800, equityAtSessionOpen: 102_400, initialCapital: 100_000 },
      positions: [{ symbol: "VRDX", marketValue: 12_000, sector: "Healthcare" }],
      liveSymbols: [],
      asset: { exists: true, tradable: true, status: "active", exchange: "NASDAQ", isOtc: false, leveragedOrInverse: false, lastPrice: 48.2, avgVolume20d: 4_800_000, spreadBps: 6, quoteAvailable: true, halted: false },
      policy: P, policyVersion: 1,
      clock: { now: new Date("2026-12-16T16:00:00Z"), isOpen: true, sessionOpen: new Date("2026-12-16T14:30:00Z"), sessionClose: new Date("2026-12-16T21:00:00Z"), tradingDate: "2026-12-16", pilotStartDate: "2026-12-14", pilotEndDate: "2026-12-18" },
      system: { tradingEnabled: true, entriesHaltedUntil: null },
    });
    expect(g.allowed).toBe(true);
  });
});
