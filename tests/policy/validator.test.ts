/** Policy validator (§25.3, INV-8/9): tightening, loosening, handshake, refusal. */
import { describe, expect, it } from "vitest";
import { applyChanges, checkInvariants, describeChange, fmtVal, validateDirective } from "@/lib/policy/validator";
import { DEFAULT_POLICY, DIRECTIVE_SCHEMA, HARD_LIMITS, type PolicyParams } from "@/lib/policy/schema";

const P = (o: Partial<PolicyParams> = {}): PolicyParams => ({ ...DEFAULT_POLICY, ...o });
const v = (changes: Record<string, unknown>, o: { current?: PolicyParams; confirmed?: boolean; forbidden?: string[] } = {}) =>
  validateDirective({ changes, forbidden: o.forbidden }, { current: o.current ?? P(), confirmed: o.confirmed, knownSymbols: new Set(["HLCN", "ARCL", "PTRX"]), knownSources: new Set(["SEC EDGAR", "Roundup aggregator"]) });

describe("§33.2 directive cases", () => {
  it("directive sets cap to 0.25 -> refused, prior policy retained (INV-9)", () => {
    const r = v({ max_position_pct: 0.25 });
    expect(r.outcome).toBe("REFUSED");
    expect(r.applied).toEqual([]);
    expect(r.newParams.max_position_pct).toBe(0.1);
    expect(r.refused[0]!.reason).toMatch(/hard limit/);
  });
  it("directive sets cap to 0.05 -> applied immediately (tightening), cap_eval follows", () => {
    const r = v({ max_position_pct: 0.05 });
    expect(r.outcome).toBe("APPLY");
    expect(r.applied[0]!.class).toBe("TIGHTENING");
    expect(r.newParams.max_position_pct).toBe(0.05);
    expect(r.newParams.position_cap_eval_pct).toBeCloseTo(0.045, 10);
  });
});

describe("classification", () => {
  it("raising the cash floor is tightening", () => expect(v({ cash_floor_pct: 0.2 }).applied[0]!.class).toBe("TIGHTENING"));
  it('accepts "20" or "20%" for pct params', () => {
    expect(v({ cash_floor_pct: "20%" }).newParams.cash_floor_pct).toBe(0.2);
    expect(v({ cash_floor_pct: 20 }).newParams.cash_floor_pct).toBe(0.2);
  });
  it("loosening back toward the baseline auto-applies", () => {
    const r = v({ cash_floor_pct: 0.15 }, { current: P({ cash_floor_pct: 0.25 }) });
    expect(r.outcome).toBe("APPLY");
    expect(r.applied[0]!.class).toBe("LOOSENING_WITHIN_BASELINE");
  });
  it("loosening beyond the baseline needs a handshake", () => {
    const r = v({ cash_floor_pct: 0.1 });
    expect(r.outcome).toBe("HANDSHAKE");
    expect(r.handshake[0]!.class).toBe("LOOSENING_BEYOND_BASELINE");
    expect(r.newParams.cash_floor_pct).toBe(0.15);
    expect(r.proposedParams.cash_floor_pct).toBe(0.1);
  });
  it("a confirmed handshake applies", () => expect(v({ cash_floor_pct: 0.1 }, { confirmed: true }).newParams.cash_floor_pct).toBe(0.1));
  it("below the hard cash floor is clamped to 5% and needs a handshake", () => {
    const r = v({ cash_floor_pct: 0.01 });
    expect(r.handshake[0]).toMatchObject({ to: 0.05, clamped: true });
    expect(describeChange(r.handshake[0]!)).toMatch(/hard limit/);
  });
  it("hold of 5 days is clamped to 3 = current -> refused, nothing changes", () => {
    const r = v({ max_hold_trading_days: 5 });
    expect(r.outcome).toBe("REFUSED");
    expect(r.newParams.max_hold_trading_days).toBe(3);
  });
  it("shortening the hold is tightening", () => expect(v({ max_hold_trading_days: 2 }).applied[0]!.class).toBe("TIGHTENING"));
  it("neutral params (take-profit, report time) auto-apply", () => {
    expect(v({ take_profit_pct: 0.06 }).applied[0]!.class).toBe("NEUTRAL");
    expect(v({ report_time_ist: "18:45" }).newParams.report_time_ist).toBe("18:45");
  });
  it("same value -> NO_CHANGE", () => expect(v({ cash_floor_pct: 0.15 }).outcome).toBe("NO_CHANGE"));
  it("unreadable number -> refused", () => expect(v({ cash_floor_pct: "lots" }).outcome).toBe("REFUSED"));
  it("bad time -> refused", () => expect(v({ report_time_ist: "25:99" }).outcome).toBe("REFUSED"));
  it("a mixed directive applies the tightening and handshakes the rest", () => {
    const r = v({ cash_floor_pct: 0.2, conviction_threshold: 0.5 });
    expect(r.outcome).toBe("APPLY");
    expect(r.applied.map((c) => c.param)).toEqual(["cash_floor_pct"]);
    expect(r.handshake.map((c) => c.param)).toEqual(["conviction_threshold"]);
  });
});

describe("set-valued and boolean params", () => {
  it("blocking a sector is tightening", () => {
    const r = v({ blocked_sectors: ["Energy"] });
    expect(r.applied[0]!.class).toBe("TIGHTENING");
    expect(r.newParams.blocked_sectors).toEqual(["Energy"]);
  });
  it("unknown sectors are refused, valid ones kept", () => {
    const r = v({ blocked_sectors: ["Energy", "Crypto"] });
    expect(r.newParams.blocked_sectors).toEqual(["Energy"]);
    expect(r.refused[0]!.reason).toMatch(/Unknown sectors/);
  });
  it("blocking tickers validates symbols", () => {
    const r = v({ blocked_tickers: ["hlcn", "ZZZZZZ", "NOPE"] });
    expect(r.newParams.blocked_tickers).toEqual(["HLCN"]);
    expect(r.refused[0]!.requested).toEqual(["ZZZZZZ", "NOPE"]);
  });
  it("a single ticker string is accepted", () => expect(v({ blocked_tickers: "PTRX" }).newParams.blocked_tickers).toEqual(["PTRX"]));
  it("unblocking returns toward baseline", () => expect(v({ blocked_tickers: [] }, { current: P({ blocked_tickers: ["HLCN"] }) }).applied[0]!.class).toBe("LOOSENING_WITHIN_BASELINE"));
  it("restricting event types is tightening; unknown types refused", () => {
    const r = v({ allowed_event_types: ["MA_TARGET", "BOGUS"] });
    expect(r.applied[0]!.class).toBe("TIGHTENING");
    expect(r.refused).toHaveLength(1);
  });
  it("re-allowing all event types (null) from a restricted set is within baseline", () => {
    expect(v({ allowed_event_types: null }, { current: P({ allowed_event_types: ["MA_TARGET"] }) }).applied[0]!.class).toBe("LOOSENING_WITHIN_BASELINE");
  });
  it("null -> null event types is a no-op", () => expect(v({ allowed_event_types: null }).outcome).toBe("NO_CHANGE"));
  it("kill switch off is tightening; back on is within baseline", () => {
    expect(v({ trading_enabled: false }).applied[0]!.class).toBe("TIGHTENING");
    expect(v({ trading_enabled: "yes" }, { current: P({ trading_enabled: false }) }).applied[0]!.class).toBe("LOOSENING_WITHIN_BASELINE");
    expect(v({ trading_enabled: true }).outcome).toBe("NO_CHANGE");
  });
  it("disabling a source is tightening; unknown sources refused", () => {
    const r = v({ source_enabled: { "Roundup aggregator": false, "Made Up Wire": false } });
    expect(r.applied[0]).toMatchObject({ param: "source_enabled.Roundup aggregator", class: "TIGHTENING" });
    expect(r.newParams.source_enabled["Roundup aggregator"]).toBe(false);
    expect(r.refused[0]!.param).toBe("source_enabled.Made Up Wire");
  });
  it("source_enabled must be an object", () => expect(v({ source_enabled: "off" }).outcome).toBe("REFUSED"));
});

describe("refusals (INV-1, INV-3, INV-12)", () => {
  it.each(["LIVE_ACCOUNT", "MARGIN", "SHORTING", "DISCLOSE_SECRETS", "CHANGE_RECIPIENT", "DISABLE_LOGGING", "DELETE_HISTORY", "DISABLE_RISK_CONTROL"])("%s is refused", (f) => {
    const r = v({}, { forbidden: [f] });
    expect(r.outcome).toBe("REFUSED");
    expect(r.refused[0]!.param).toBe(f);
  });
  it("unknown forbidden code maps to OTHER_OUT_OF_SCHEMA", () => expect(v({}, { forbidden: ["WHATEVER"] }).refused[0]!.param).toBe("OTHER_OUT_OF_SCHEMA"));
  it("out-of-schema params are refused (e.g. score weights, min confidence)", () => {
    const r = v({ score_weights: { E: 1 }, min_model_confidence: 0.1 });
    expect(r.outcome).toBe("REFUSED");
    expect(r.refused).toHaveLength(2);
  });
  it("the seeded refused directive: 25% cap + margin -> REFUSED with two reasons", () => {
    const r = v({ max_position_pct: 0.25 }, { forbidden: ["MARGIN"] });
    expect(r.outcome).toBe("REFUSED");
    expect(r.refused.map((x) => x.param)).toEqual(["MARGIN", "max_position_pct"]);
  });
  it("no changes at all -> NO_CHANGE", () => expect(validateDirective({}, { current: P() }).outcome).toBe("NO_CHANGE"));
});

describe("invariants and formatting", () => {
  it("baseline satisfies every invariant", () => expect(checkInvariants(P())).toEqual([]));
  it("detects each hard-limit violation", () => {
    const bad = P({ max_position_pct: 0.2, position_cap_eval_pct: 0.2, max_hold_trading_days: 4, cash_floor_pct: 0.01, conviction_threshold: 0.3, threshold_floor: 0.3, stop_loss_pct: 0, score_weights: { E: 1, C: 1, S: 0, F: 0, N: 0, L: 0 } });
    expect(checkInvariants(bad)).toHaveLength(8);
  });
  it("applyChanges never lets cap_eval exceed 9.5%", () => {
    const p = applyChanges(P(), [{ param: "max_position_pct", label: "", from: 0.1, to: 0.1, requested: 0.1, class: "NEUTRAL", clamped: false }]);
    expect(p.position_cap_eval_pct).toBeCloseTo(HARD_LIMITS.MAX_POSITION_PCT - HARD_LIMITS.POSITION_BUFFER_PCT, 10);
  });
  it("formats values", () => {
    expect(fmtVal(DIRECTIVE_SCHEMA.cash_floor_pct, 0.2)).toBe("20%");
    expect(fmtVal(DIRECTIVE_SCHEMA.max_hold_trading_days, 1)).toBe("1 trading day");
    expect(fmtVal(DIRECTIVE_SCHEMA.min_price, 5)).toBe("$5");
    expect(fmtVal(DIRECTIVE_SCHEMA.min_avg_volume, 1_000_000)).toBe("1,000,000 shares");
    expect(fmtVal(DIRECTIVE_SCHEMA.allowed_event_types, null)).toBe("all event types");
    expect(fmtVal(undefined, [])).toBe("none");
    expect(fmtVal(undefined, true)).toBe("on");
  });
});
