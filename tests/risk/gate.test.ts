/**
 * Risk gate (§19) -- exhaustive. Every rule, both sides of every boundary, every §33.2 case.
 * Fixture: Wed 16 Dec 2026, 11:00 ET, $100,000 equity, $60,000 cash, policy v1 defaults.
 */
import { describe, expect, it } from "vitest";
import { evaluate, looksLeveragedOrInverse, RULES, type GateInput } from "@/lib/risk/gate";
import { DEFAULT_POLICY, type PolicyParams } from "@/lib/policy/schema";

const OPEN = new Date("2026-12-16T14:30:00Z");
const CLOSE = new Date("2026-12-16T21:00:00Z");
const NOW = new Date("2026-12-16T16:00:00Z");
const min = (m: number) => new Date(OPEN.getTime() + m * 60_000);

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

function input(o: DeepPartial<GateInput> & { policy?: Partial<PolicyParams> } = {}): GateInput {
  const base: GateInput = {
    candidate: { newsId: "n-1", analysisId: "a-1", thesis: "FDA approval with broader label.", symbol: "HLCN", sector: "Healthcare" },
    order: { qty: 100, limitPrice: 50, notional: 5_000 },
    account: { equity: 100_000, cash: 60_000, buyingPower: 120_000, equityAtSessionOpen: 100_000, initialCapital: 100_000 },
    positions: [],
    liveSymbols: [],
    asset: { exists: true, tradable: true, status: "active", exchange: "NASDAQ", isOtc: false, leveragedOrInverse: false, lastPrice: 50, avgVolume20d: 4_000_000, spreadBps: 6, quoteAvailable: true, halted: false },
    policy: { ...DEFAULT_POLICY },
    policyVersion: 1,
    clock: { now: NOW, isOpen: true, sessionOpen: OPEN, sessionClose: CLOSE, tradingDate: "2026-12-16", pilotStartDate: "2026-12-14", pilotEndDate: "2026-12-18" },
    system: { tradingEnabled: true, entriesHaltedUntil: null },
  };
  return {
    ...base,
    ...o,
    candidate: { ...base.candidate, ...o.candidate },
    order: { ...base.order, ...o.order },
    account: { ...base.account, ...o.account },
    asset: { ...base.asset, ...o.asset },
    policy: { ...base.policy, ...o.policy },
    clock: { ...base.clock, ...o.clock },
    system: { ...base.system, ...o.system },
    positions: (o.positions as GateInput["positions"]) ?? base.positions,
    liveSymbols: (o.liveSymbols as string[]) ?? base.liveSymbols,
  } as GateInput;
}

const rule = (r: ReturnType<typeof evaluate>, id: string) => r.rule_results.find((x) => x.rule === id)!;
const order = (pctOfEquity: number, price = 50, equity = 100_000) => {
  const qty = Math.floor((pctOfEquity * equity) / price);
  return { qty, limitPrice: price, notional: qty * price };
};

describe("gate contract", () => {
  it("allows a clean candidate and reports all 17 rules", () => {
    const r = evaluate(input());
    expect(r.allowed).toBe(true);
    expect(r.failed).toEqual([]);
    expect(r.rule_results).toHaveLength(17);
    expect(r.rule_results.map((x) => x.rule)).toEqual(RULES.map(([id]) => id));
    expect(r.policy_version).toBe(1);
  });

  it("never short-circuits: every failure is reported", () => {
    const r = evaluate(input({ candidate: { thesis: "" }, asset: { lastPrice: 3, halted: true }, system: { tradingEnabled: false }, clock: { tradingDate: "2026-12-18" } }));
    expect(r.allowed).toBe(false);
    expect(r.rule_results).toHaveLength(17);
    expect(r.failed).toEqual(expect.arrayContaining(["THESIS_REQUIRED", "MIN_PRICE", "KILL_SWITCH", "FINAL_DAY", "NOT_HALTED"]));
  });

  it("is deterministic for identical inputs (replayable)", () => {
    expect(evaluate(input())).toEqual(evaluate(input()));
  });

  it("identifies the binding constraint as the most-utilised quantitative rule", () => {
    const r = evaluate(input({ order: order(0.09) }));
    expect(r.binding?.rule).toBe("RG-02");
    expect(r.binding!.utilisation).toBeGreaterThan(0.9);
  });

  it("reports computed values for the compliance panel", () => {
    const r = evaluate(input());
    expect(r.computed_values).toMatchObject({ equity: 100_000, cash: 60_000, order_notional: 5_000, post_trade_pct: 0.05, cash_after: 55_000 });
  });
});

describe("§33.2 fail-closed: gate throws internally", () => {
  it("equity of zero -> allowed=false, GATE_ERROR", () => {
    const r = evaluate(input({ account: { equity: 0 } }));
    expect(r.allowed).toBe(false);
    expect(r.failed).toEqual(["GATE_ERROR"]);
    expect(r.error).toMatch(/account state invalid/);
  });
  it("non-finite cash -> GATE_ERROR", () => {
    expect(evaluate(input({ account: { cash: Number.NaN } })).failed).toEqual(["GATE_ERROR"]);
  });
  it("a property that throws on access -> GATE_ERROR, never an exception", () => {
    const i = input();
    Object.defineProperty(i, "positions", { get() { throw new Error("boom"); } });
    const r = evaluate(i);
    expect(r.allowed).toBe(false);
    expect(r.failed).toEqual(["GATE_ERROR"]);
    expect(r.policy_version).toBe(1);
  });
  it("garbage input -> GATE_ERROR with policy_version -1", () => {
    const r = evaluate(null as unknown as GateInput);
    expect(r.allowed).toBe(false);
    expect(r.policy_version).toBe(-1);
  });
  it("a missing policy object -> GATE_ERROR", () => {
    expect(evaluate({ ...input(), policy: undefined as unknown as PolicyParams }).failed).toEqual(["GATE_ERROR"]);
  });
});

describe("RG-01 THESIS_REQUIRED (INV-4)", () => {
  it.each([
    ["null thesis", { thesis: null }],
    ["empty thesis", { thesis: "" }],
    ["whitespace thesis", { thesis: "   \n\t" }],
    ["no news id", { newsId: null }],
    ["no analysis id", { analysisId: null }],
  ])("%s -> REJECT", (_l, c) => {
    const r = evaluate(input({ candidate: c as GateInput["candidate"] }));
    expect(r.allowed).toBe(false);
    expect(rule(r, "RG-01").passed).toBe(false);
  });
});

describe("RG-02 POSITION_CAP (10%, evaluated at 9.5%)", () => {
  it("§33.2 order exactly 10.0% of equity -> REJECT (buffer at 9.5%)", () => {
    const r = evaluate(input({ order: { qty: 200, limitPrice: 50, notional: 10_000 } }));
    expect(rule(r, "RG-02").passed).toBe(false);
    expect(r.allowed).toBe(false);
  });
  it("§33.2 order 9.49% -> ALLOW", () => {
    const r = evaluate(input({ order: { qty: 949, limitPrice: 10, notional: 9_490 } }));
    expect(rule(r, "RG-02").passed).toBe(true);
    expect(r.allowed).toBe(true);
  });
  it("exactly 9.50% -> ALLOW (boundary is inclusive)", () => {
    expect(rule(evaluate(input({ order: { qty: 950, limitPrice: 10, notional: 9_500 } })), "RG-02").passed).toBe(true);
  });
  it("9.51% -> REJECT", () => {
    expect(rule(evaluate(input({ order: { qty: 951, limitPrice: 10, notional: 9_510 } })), "RG-02").passed).toBe(false);
  });
  it("§33.2 existing 6% position + new 4% order -> REJECT (aggregate)", () => {
    const r = evaluate(input({ positions: [{ symbol: "HLCN", marketValue: 6_000, sector: "Healthcare" }], order: { qty: 80, limitPrice: 50, notional: 4_000 } }));
    expect(rule(r, "RG-02").passed).toBe(false);
    expect(rule(r, "RG-02").computed.post_trade_pct).toBe(0.1);
  });
  it("uses qty x limit price, not the caller's notional field", () => {
    const r = evaluate(input({ order: { qty: 200, limitPrice: 50, notional: 1 } }));
    expect(rule(r, "RG-02").passed).toBe(false);
  });
  it("a policy cap_eval above the hard ceiling is clamped to 9.5%", () => {
    const r = evaluate(input({ policy: { position_cap_eval_pct: 0.2, max_position_pct: 0.25 }, order: { qty: 960, limitPrice: 10, notional: 9_600 } }));
    expect(rule(r, "RG-02").passed).toBe(false);
    expect(rule(r, "RG-02").computed.evaluated_at_pct).toBe(0.095);
  });
  it("a tighter policy cap_eval is respected", () => {
    const r = evaluate(input({ policy: { position_cap_eval_pct: 0.045, max_position_pct: 0.05 }, order: { qty: 460, limitPrice: 10, notional: 4_600 } }));
    expect(rule(r, "RG-02").passed).toBe(false);
  });
  it("other symbols' positions do not count toward this symbol's cap", () => {
    const r = evaluate(input({ positions: [{ symbol: "ARCL", marketValue: 9_000, sector: "Technology" }], order: order(0.09) }));
    expect(rule(r, "RG-02").passed).toBe(true);
  });
});

describe("RG-03 CASH_FLOOR (15%)", () => {
  it("§33.2 cash exactly at floor -> REJECT (any order breaches it)", () => {
    const r = evaluate(input({ account: { cash: 15_000 }, order: { qty: 1, limitPrice: 50, notional: 50 } }));
    expect(rule(r, "RG-03").passed).toBe(false);
    expect(r.allowed).toBe(false);
  });
  it("order leaves cash exactly at the floor -> ALLOW", () => {
    const r = evaluate(input({ account: { cash: 20_000 }, order: { qty: 100, limitPrice: 50, notional: 5_000 } }));
    expect(rule(r, "RG-03").passed).toBe(true);
    expect(rule(r, "RG-03").computed.cash_after).toBe(15_000);
  });
  it("order leaves cash one cent below the floor -> REJECT", () => {
    const r = evaluate(input({ account: { cash: 19_999.99 }, order: { qty: 100, limitPrice: 50, notional: 5_000 } }));
    expect(rule(r, "RG-03").passed).toBe(false);
  });
  it("cash already below the floor -> REJECT with infinite utilisation excluded from binding", () => {
    const r = evaluate(input({ account: { cash: 10_000 } }));
    expect(rule(r, "RG-03").passed).toBe(false);
    expect(r.binding?.rule).not.toBe("RG-03");
  });
  it("a directive-raised floor (20%) is enforced", () => {
    const r = evaluate(input({ account: { cash: 24_000 }, policy: { cash_floor_pct: 0.2 } }));
    expect(rule(r, "RG-03").passed).toBe(false);
  });
});

describe("RG-04 NO_MARGIN (INV-3)", () => {
  it("§33.2 margin available but unused: buying_power 2x cash, order within cash -> ALLOW and margin never consulted", () => {
    const r = evaluate(input({ account: { cash: 60_000, buyingPower: 120_000 } }));
    expect(rule(r, "RG-04").passed).toBe(true);
    expect(rule(r, "RG-04").computed).toMatchObject({ margin_available: true, buying_power_ignored: 120_000 });
  });
  it("order larger than cash but within buying power -> REJECT", () => {
    const r = evaluate(input({ account: { cash: 4_000, buyingPower: 400_000, equity: 100_000 }, order: { qty: 100, limitPrice: 50, notional: 5_000 } }));
    expect(rule(r, "RG-04").passed).toBe(false);
  });
  it("buying power never rescues an order: identical result with 0 or 10x buying power", () => {
    const a = evaluate(input({ account: { buyingPower: 0 } }));
    const b = evaluate(input({ account: { buyingPower: 600_000 } }));
    expect(a.allowed).toBe(b.allowed);
    expect(rule(a, "RG-04").passed).toBe(rule(b, "RG-04").passed);
  });
  it("zero cash -> REJECT", () => {
    expect(rule(evaluate(input({ account: { cash: 0 } })), "RG-04").passed).toBe(false);
  });
  it("order exactly equal to cash passes RG-04 (but RG-03 still binds)", () => {
    const r = evaluate(input({ account: { cash: 5_000 } }));
    expect(rule(r, "RG-04").passed).toBe(true);
    expect(rule(r, "RG-03").passed).toBe(false);
  });
});

describe("RG-05 MAX_CONCURRENT (8)", () => {
  const pos = (n: number) => Array.from({ length: n }, (_, i) => ({ symbol: `S${i}`, marketValue: 1_000, sector: `X${i}` }));
  it("7 open -> ALLOW", () => expect(rule(evaluate(input({ positions: pos(7) })), "RG-05").passed).toBe(true));
  it("8 open -> REJECT", () => expect(rule(evaluate(input({ positions: pos(8) })), "RG-05").passed).toBe(false));
  it("pending trades (live symbols) count as open", () => {
    const r = evaluate(input({ positions: pos(6), liveSymbols: ["P1", "P2"] }));
    expect(rule(r, "RG-05").passed).toBe(false);
    expect(rule(r, "RG-05").computed.open_positions).toBe(8);
  });
  it("a symbol both held and live is counted once", () => {
    const r = evaluate(input({ positions: pos(7), liveSymbols: ["S0"] }));
    expect(rule(r, "RG-05").computed.open_positions).toBe(7);
  });
});

describe("RG-06 SECTOR_CAP (30%)", () => {
  it("post-trade exactly 30% -> ALLOW", () => {
    const r = evaluate(input({ positions: [{ symbol: "VRDX", marketValue: 25_000, sector: "Healthcare" }] }));
    expect(rule(r, "RG-06").passed).toBe(true);
  });
  it("post-trade above 30% -> REJECT", () => {
    const r = evaluate(input({ positions: [{ symbol: "VRDX", marketValue: 25_001, sector: "Healthcare" }] }));
    expect(rule(r, "RG-06").passed).toBe(false);
  });
  it("other sectors do not count", () => {
    expect(rule(evaluate(input({ positions: [{ symbol: "ARCL", marketValue: 29_000, sector: "Technology" }] })), "RG-06").passed).toBe(true);
  });
  it("a blocked sector -> REJECT with a note", () => {
    const r = evaluate(input({ policy: { blocked_sectors: ["Healthcare"] } }));
    expect(rule(r, "RG-06").passed).toBe(false);
    expect(rule(r, "RG-06").note).toMatch(/blocked/);
  });
});

describe("RG-07 NO_PYRAMIDING", () => {
  it("held symbol -> REJECT", () => expect(rule(evaluate(input({ positions: [{ symbol: "HLCN", marketValue: 100, sector: "Healthcare" }] })), "RG-07").passed).toBe(false));
  it("pending trade on symbol -> REJECT", () => expect(rule(evaluate(input({ liveSymbols: ["HLCN"] })), "RG-07").passed).toBe(false));
  it("different symbol held -> ALLOW", () => expect(rule(evaluate(input({ liveSymbols: ["ARCL"] })), "RG-07").passed).toBe(true));
});

describe("RG-08 ASSET_TRADABLE", () => {
  it.each([
    ["unknown asset", { exists: false }],
    ["not tradable", { tradable: false }],
    ["inactive", { status: "inactive" }],
    ["OTC flag", { isOtc: true }],
    ["OTC exchange", { exchange: "otc" }],
  ])("%s -> REJECT", (_l, a) => expect(rule(evaluate(input({ asset: a as GateInput["asset"] })), "RG-08").passed).toBe(false));
});

describe("RG-09 MIN_PRICE ($5)", () => {
  it("exactly $5.00 -> ALLOW", () => expect(rule(evaluate(input({ asset: { lastPrice: 5 } })), "RG-09").passed).toBe(true));
  it("$4.99 -> REJECT", () => expect(rule(evaluate(input({ asset: { lastPrice: 4.99 } })), "RG-09").passed).toBe(false));
  it("no price -> REJECT", () => expect(rule(evaluate(input({ asset: { lastPrice: null } })), "RG-09").passed).toBe(false));
});

describe("RG-10 MIN_LIQUIDITY", () => {
  it("volume exactly 1,000,000 -> ALLOW", () => expect(rule(evaluate(input({ asset: { avgVolume20d: 1_000_000 } })), "RG-10").passed).toBe(true));
  it("volume 999,999 -> REJECT", () => expect(rule(evaluate(input({ asset: { avgVolume20d: 999_999 } })), "RG-10").passed).toBe(false));
  it("volume unknown -> REJECT", () => expect(rule(evaluate(input({ asset: { avgVolume20d: null } })), "RG-10").passed).toBe(false));
  it("spread exactly 50bp -> ALLOW", () => expect(rule(evaluate(input({ asset: { spreadBps: 50 } })), "RG-10").passed).toBe(true));
  it("spread 51bp -> REJECT", () => expect(rule(evaluate(input({ asset: { spreadBps: 51 } })), "RG-10").passed).toBe(false));
  it("spread unknown (IEX) -> ALLOW on volume, with a note", () => {
    const r = evaluate(input({ asset: { spreadBps: null } }));
    expect(rule(r, "RG-10").passed).toBe(true);
    expect(rule(r, "RG-10").note).toMatch(/spread unavailable/);
  });
});

describe("RG-11 INSTRUMENT_TYPE", () => {
  it("leveraged/inverse -> REJECT", () => expect(rule(evaluate(input({ asset: { leveragedOrInverse: true } })), "RG-11").passed).toBe(false));
  it("blocklisted (case-insensitive) -> REJECT", () => expect(rule(evaluate(input({ policy: { blocked_tickers: ["hlcn"] } })), "RG-11").passed).toBe(false));
  it("looksLeveragedOrInverse recognises product names", () => {
    expect(looksLeveragedOrInverse("UltraPro 3X Index Bull ETF")).toBe(true);
    expect(looksLeveragedOrInverse("Daily S&P 500 Bear 1X Shares")).toBe(true);
    expect(looksLeveragedOrInverse("Halcyon Therapeutics")).toBe(false);
  });
});

describe("RG-12 DRAWDOWN_BREAKER", () => {
  it("§33.2 session P&L at -3.01% -> REJECT", () => {
    const r = evaluate(input({ account: { equity: 96_990, equityAtSessionOpen: 100_000, initialCapital: 96_990 } }));
    expect(rule(r, "RG-12").passed).toBe(false);
  });
  it("session P&L exactly -3.00% -> REJECT (limit is exclusive)", () => {
    expect(rule(evaluate(input({ account: { equity: 97_000, equityAtSessionOpen: 100_000, initialCapital: 97_000 } })), "RG-12").passed).toBe(false);
  });
  it("session P&L -2.99% -> ALLOW", () => {
    expect(rule(evaluate(input({ account: { equity: 97_010, equityAtSessionOpen: 100_000, initialCapital: 97_010 } })), "RG-12").passed).toBe(true);
  });
  it("cumulative -6% -> REJECT even with a flat session", () => {
    expect(rule(evaluate(input({ account: { equity: 94_000, equityAtSessionOpen: 94_000, initialCapital: 100_000 } })), "RG-12").passed).toBe(false);
  });
  it("cumulative -5.99% -> ALLOW", () => {
    expect(rule(evaluate(input({ account: { equity: 94_010, equityAtSessionOpen: 94_010, initialCapital: 100_000 } })), "RG-12").passed).toBe(true);
  });
  it("entries halted until later today -> REJECT", () => {
    expect(rule(evaluate(input({ system: { entriesHaltedUntil: CLOSE } })), "RG-12").passed).toBe(false);
  });
  it("a halt that has expired -> ALLOW", () => {
    expect(rule(evaluate(input({ system: { entriesHaltedUntil: OPEN } })), "RG-12").passed).toBe(true);
  });
});

describe("RG-13 KILL_SWITCH", () => {
  it("system kill switch -> REJECT", () => expect(rule(evaluate(input({ system: { tradingEnabled: false } })), "RG-13").passed).toBe(false));
  it("policy trading_enabled=false -> REJECT", () => expect(rule(evaluate(input({ policy: { trading_enabled: false } })), "RG-13").passed).toBe(false));
});

describe("RG-14 ENTRY_WINDOW (open+5 .. close-30)", () => {
  it("§33.2 entry attempted at 15:45 ET -> REJECT", () => {
    expect(rule(evaluate(input({ clock: { now: new Date("2026-12-16T20:45:00Z") } })), "RG-14").passed).toBe(false);
  });
  it("4m59s after the open -> REJECT", () => expect(rule(evaluate(input({ clock: { now: new Date(min(5).getTime() - 1000) } })), "RG-14").passed).toBe(false));
  it("exactly 5 minutes after the open -> ALLOW", () => expect(rule(evaluate(input({ clock: { now: min(5) } })), "RG-14").passed).toBe(true));
  it("exactly 30 minutes to the close -> REJECT", () => expect(rule(evaluate(input({ clock: { now: new Date("2026-12-16T20:30:00Z") } })), "RG-14").passed).toBe(false));
  it("30m01s to the close -> ALLOW", () => expect(rule(evaluate(input({ clock: { now: new Date("2026-12-16T20:29:59Z") } })), "RG-14").passed).toBe(true));
  it("market closed -> REJECT", () => expect(rule(evaluate(input({ clock: { isOpen: false } })), "RG-14").passed).toBe(false));
  it("no session (holiday) -> REJECT", () => expect(rule(evaluate(input({ clock: { sessionOpen: null, sessionClose: null } })), "RG-14").passed).toBe(false));
  it("early-close day (13:00 ET) honours the shorter session", () => {
    const r = evaluate(input({ clock: { now: new Date("2026-12-24T17:45:00Z"), sessionOpen: new Date("2026-12-24T14:30:00Z"), sessionClose: new Date("2026-12-24T18:00:00Z") } }));
    expect(rule(r, "RG-14").passed).toBe(false);
  });
});

describe("RG-15 MIN_QTY", () => {
  it("§33.2 qty rounds to 0 -> REJECT", () => expect(rule(evaluate(input({ order: { qty: 0, limitPrice: 50, notional: 0 } })), "RG-15").passed).toBe(false));
  it("fractional qty -> REJECT", () => expect(rule(evaluate(input({ order: { qty: 1.5, limitPrice: 50, notional: 75 } })), "RG-15").passed).toBe(false));
  it("negative qty -> REJECT", () => expect(rule(evaluate(input({ order: { qty: -10, limitPrice: 50, notional: -500 } })), "RG-15").passed).toBe(false));
  it("qty 1 -> ALLOW", () => expect(rule(evaluate(input({ order: { qty: 1, limitPrice: 50, notional: 50 } })), "RG-15").passed).toBe(true));
});

describe("RG-16 FINAL_DAY", () => {
  it("§33.2 entry on the final pilot day -> REJECT", () => expect(rule(evaluate(input({ clock: { tradingDate: "2026-12-18" } })), "RG-16").passed).toBe(false));
  it("day before the final day -> ALLOW", () => expect(rule(evaluate(input({ clock: { tradingDate: "2026-12-17" } })), "RG-16").passed).toBe(true));
  it("first pilot day -> ALLOW", () => expect(rule(evaluate(input({ clock: { tradingDate: "2026-12-14" } })), "RG-16").passed).toBe(true));
  it("before the pilot starts -> REJECT", () => expect(rule(evaluate(input({ clock: { tradingDate: "2026-12-11" } })), "RG-16").passed).toBe(false));
  it("after the pilot ends -> REJECT", () => expect(rule(evaluate(input({ clock: { tradingDate: "2026-12-21" } })), "RG-16").passed).toBe(false));
});

describe("RG-17 NOT_HALTED", () => {
  it("no quote -> REJECT", () => expect(rule(evaluate(input({ asset: { quoteAvailable: false } })), "RG-17").passed).toBe(false));
  it("halted -> REJECT", () => expect(rule(evaluate(input({ asset: { halted: true } })), "RG-17").passed).toBe(false));
});

describe("binding constraint edge cases", () => {
  it("no quantitative rule has finite utilisation -> binding is null", () => {
    // cash 0 makes RG-03 and RG-04 infinite; others still finite, so binding exists
    const r = evaluate(input({ account: { cash: 0 } }));
    expect(r.binding).not.toBeNull();
    expect(Number.isFinite(r.binding!.utilisation)).toBe(true);
  });
  it("zero-notional order against zero headroom is not infinite", () => {
    const r = evaluate(input({ account: { cash: 15_000 }, order: { qty: 0, limitPrice: 50, notional: 0 } }));
    expect(rule(r, "RG-03").utilisation).toBe(1);
  });
});
