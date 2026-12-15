/** Scorer (§18), pacing (§18.4), Beta trust (§17), calendar (§22.3), exits (§22). */
import { describe, expect, it } from "vitest";
import { checkPreconditions, combine, freshnessFactor, liquidityFactor, noveltyFactor, rankCandidates, scoreCandidate, type AnalysisLike } from "@/lib/decision/score";
import { pacing } from "@/lib/decision/pacing";
import { eventLabel, eventPrior, isEventType } from "@/lib/decision/taxonomy";
import { DEFAULT_POLICY } from "@/lib/policy/schema";
import { decay, labelOutcome, mean, outcomeWeight, priorFor, realisedPnl, reward, shouldSuspend, sigma, thesisProvedOut, update } from "@/lib/trust/beta";
import { addTradingDays, buildNyseCalendar, CalendarError, holdingSessions, isTradingDay, marketState, pilotProgress, plannedExitDate, sessionsInRange } from "@/lib/broker/calendar";
import { decideExit, type ExitInputs } from "@/lib/broker/exits";

const W = DEFAULT_POLICY.score_weights;
const A = (o: Partial<AnalysisLike> = {}): AnalysisLike => ({ event_type: "GUIDANCE_RAISE", direction: "BULLISH", confidence: 0.84, magnitude_band: "MODERATE", materiality: 0.78, is_company_specific: true, already_priced_in: false, ...o });

describe("score (§18)", () => {
  it("§32 worked example factors: the formula gives 0.7924 (the PRD prints 0.783 -- an arithmetic slip; see ASSUMPTIONS)", () => {
    // 0.75^.30 x 0.655^.25 x 0.90^.20 x 0.84^.10 x 1^.10 x 0.96^.05 = 0.9173 x 0.8996 x 0.9791 x 0.9827 x 1 x 0.9980
    expect(combine({ E: 0.75, C: 0.655, S: 0.9, F: 0.84, N: 1, L: 0.96 }, W)).toBeCloseTo(0.7924, 4);
  });
  it("factors from inputs match the worked example", () => {
    const s = scoreCandidate({ analysis: A(), ageMinutes: 16, sourceTrust: [0.9, 0.7, 0.5], priorTheses: 0, liquidity: { lastPrice: 62.4, avgVolume20d: 8_000_000, spreadBps: 5, resolutionConf: 1 } }, W);
    expect(s.E).toBe(0.75);
    expect(s.C).toBeCloseTo(0.6552, 4);
    expect(s.S).toBe(0.9); // max of contributors
    expect(s.F).toBeCloseTo(0.8371, 4);
    expect(s.score).toBeGreaterThan(0.77);
  });
  it("geometric: any zero factor zeroes the score", () => {
    expect(combine({ E: 0.8, C: 0.8, S: 0.9, F: 0.9, N: 0, L: 0.9 }, W)).toBe(0);
  });
  it("a zero-weight factor is ignored", () => {
    expect(combine({ E: 0.8, C: 0.8, S: 0.9, F: 0.9, N: 0, L: 0.9 }, { ...W, N: 0 })).toBeGreaterThan(0);
  });
  it("no contributing sources -> S = 0 -> score 0", () => {
    expect(scoreCandidate({ analysis: A(), ageMinutes: 1, sourceTrust: [], priorTheses: 0, liquidity: { lastPrice: 50, avgVolume20d: 5e6, spreadBps: 5, resolutionConf: 1 } }, W).score).toBe(0);
  });
  it("§17.4 trust 0.500 -> 0.415 multiplies conviction by 0.964", () => {
    const base = { E: 0.8, C: 0.6, F: 0.9, N: 1, L: 0.95 };
    const ratio = combine({ ...base, S: 0.415 }, W) / combine({ ...base, S: 0.5 }, W);
    expect(ratio).toBeCloseTo(0.964, 2);
  });
  it("freshness F = exp(-age/90), clamped at age 0", () => {
    expect(freshnessFactor(0)).toBe(1);
    expect(freshnessFactor(90)).toBeCloseTo(0.3679, 4);
    expect(freshnessFactor(-10)).toBe(1);
  });
  it("novelty 1 / 0.35 / 0", () => {
    expect([0, 1, 2, 5].map(noveltyFactor)).toEqual([1, 0.35, 0, 0]);
  });
  it("liquidity stays in [0.70, 1.00]", () => {
    expect(liquidityFactor({ lastPrice: null, avgVolume20d: null, spreadBps: null, resolutionConf: null })).toBeCloseTo(0.775, 4);
    expect(liquidityFactor({ lastPrice: 500, avgVolume20d: 1e9, spreadBps: 0, resolutionConf: 1 })).toBe(1);
    expect(liquidityFactor({ lastPrice: 1, avgVolume20d: 1, spreadBps: 500, resolutionConf: 0 })).toBe(0.7);
  });
  it("ranks by score, then freshness, then id", () => {
    const r = rankCandidates([{ id: "b", score: 0.7, ageMinutes: 5 }, { id: "a", score: 0.7, ageMinutes: 5 }, { id: "c", score: 0.8, ageMinutes: 50 }, { id: "d", score: 0.7, ageMinutes: 1 }]);
    expect(r.map((x) => x.id)).toEqual(["c", "d", "a", "b"]);
  });
});

describe("preconditions (§18.1)", () => {
  const P = DEFAULT_POLICY;
  it("a clean bullish item passes", () => expect(checkPreconditions(A(), 10, P)).toEqual([]));
  it.each([
    ["OTHER", { event_type: "OTHER" }, "NOT_MATERIAL"],
    ["unclear", { direction: "UNCLEAR" }, "UNCLEAR_DIRECTION"],
    ["bearish", { direction: "BEARISH" }, "DIRECTION_NOT_ACTIONABLE"],
    ["neutral", { direction: "NEUTRAL" }, "DIRECTION_NOT_ACTIONABLE"],
    ["low confidence", { confidence: 0.54 }, "LOW_CONFIDENCE"],
    ["priced in", { already_priced_in: true }, "ALREADY_PRICED_IN"],
    ["not company specific", { is_company_specific: false }, "NOT_COMPANY_SPECIFIC"],
    ["negligible", { magnitude_band: "NEGLIGIBLE" }, "IMMATERIAL"],
    ["unknown event", { event_type: "MADE_UP" }, "EVENT_NOT_ACTIONABLE"],
  ])("%s -> %s", (_l, o, code) => expect(checkPreconditions(A(o as Partial<AnalysisLike>), 10, P)).toContain(code));
  it("stale news (age > horizon) -> STALE_NEWS; exactly at horizon passes", () => {
    expect(checkPreconditions(A(), 361, P)).toContain("STALE_NEWS");
    expect(checkPreconditions(A(), 360, P)).toEqual([]);
  });
  it("confidence exactly at the minimum passes", () => expect(checkPreconditions(A({ confidence: 0.55 }), 10, P)).toEqual([]));
  it("allowed_event_types restricts", () => expect(checkPreconditions(A(), 10, { ...P, allowed_event_types: ["MA_TARGET"] })).toContain("EVENT_NOT_ACTIONABLE"));
  it("broad ETF exempt from company-specific", () => expect(checkPreconditions(A({ is_company_specific: false }), 10, P, { isBroadEtf: true })).toEqual([]));
  it("NaN confidence fails closed", () => expect(checkPreconditions(A({ confidence: Number.NaN }), 10, P)).toContain("LOW_CONFIDENCE"));
});

describe("taxonomy", () => {
  it("priors and labels", () => {
    expect(eventPrior("MA_TARGET")).toBe(0.85);
    expect(eventPrior("nope")).toBe(0);
    expect(isEventType("GUIDANCE_RAISE")).toBe(true);
    expect(isEventType("x")).toBe(false);
    expect(eventLabel("GUIDANCE_RAISE")).toBe("guidance raise");
  });
});

describe("pacing governor (§18.4)", () => {
  const P = DEFAULT_POLICY;
  it("on pace -> tau_base", () => expect(pacing({ tradesOpened: 5, entrySessionsElapsed: 1, entrySessionsTotal: 4 }, P)).toMatchObject({ tauEffective: 0.62, state: "ON_PACE" }));
  it("one trade behind -> 0.60 (as in §32)", () => expect(pacing({ tradesOpened: 4, entrySessionsElapsed: 1, entrySessionsTotal: 4 }, P).tauEffective).toBe(0.6));
  it("far behind is floored at 0.55 -- never forced lower", () => expect(pacing({ tradesOpened: 0, entrySessionsElapsed: 4, entrySessionsTotal: 4 }, P)).toMatchObject({ tauEffective: 0.55, state: "BEHIND" }));
  it("far ahead is capped at 0.72", () => expect(pacing({ tradesOpened: 20, entrySessionsElapsed: 1, entrySessionsTotal: 4 }, P)).toMatchObject({ tauEffective: 0.72, state: "AHEAD" }));
  it("a directive tau_base outside the band widens it rather than being undone", () => {
    expect(pacing({ tradesOpened: 5, entrySessionsElapsed: 1, entrySessionsTotal: 4 }, { ...P, conviction_threshold: 0.8 }).tauEffective).toBe(0.8);
    expect(pacing({ tradesOpened: 5, entrySessionsElapsed: 1, entrySessionsTotal: 4 }, { ...P, conviction_threshold: 0.5 }).tauEffective).toBe(0.5);
  });
  it("guards division by zero and out-of-range elapsed", () => {
    expect(pacing({ tradesOpened: 0, entrySessionsElapsed: 9, entrySessionsTotal: 0 }, P).expectedByNow).toBe(20);
    expect(pacing({ tradesOpened: 0, entrySessionsElapsed: -3, entrySessionsTotal: 4 }, P).expectedByNow).toBe(0);
  });
});

describe("Beta source trust (§17)", () => {
  it("§17.4 aggregator demoted over three trades: 0.500 -> 0.463 -> 0.424 -> 0.415", () => {
    let s = priorFor("AGGREGATOR");
    expect(mean(s)).toBe(0.5);
    const r1 = reward(-0.041);
    expect(r1).toBeCloseTo(0.09, 4);
    s = update(s, r1);
    expect(s).toEqual({ alpha: 5.09, beta: 5.91 });
    expect(mean(s)).toBeCloseTo(0.463, 3);
    s = update(s, reward(-0.05));
    expect(s).toEqual({ alpha: 5.09, beta: 6.91 });
    expect(mean(s)).toBeCloseTo(0.424, 3);
    s = update(s, reward(-0.02));
    expect(s.alpha).toBeCloseTo(5.39, 4);
    expect(s.beta).toBeCloseTo(7.61, 4);
    expect(mean(s)).toBeCloseTo(0.415, 3);
  });
  it("tier priors", () => {
    expect(mean(priorFor("REGULATORY"))).toBe(0.9);
    expect(mean(priorFor("PRIMARY_WIRE"))).toBe(0.7);
    expect(mean(priorFor("SCHEDULED"))).toBe(0.8);
    expect(mean(priorFor("nonsense"))).toBe(0.3);
  });
  it("reward is graded and clamped", () => {
    expect(reward(0)).toBe(0.5);
    expect(reward(0.05)).toBe(1);
    expect(reward(0.2)).toBe(1);
    expect(reward(-0.2)).toBe(0);
    expect(reward(0.025, 0)).toBe(0.75); // invalid tau falls back to 5%
  });
  it("update clamps r and supports half weight", () => {
    expect(update({ alpha: 5, beta: 5 }, 2)).toEqual({ alpha: 6, beta: 5 });
    expect(update({ alpha: 5, beta: 5 }, 1, 0.5)).toEqual({ alpha: 5.5, beta: 5 });
  });
  it("daily forgetting pulls toward the prior", () => {
    expect(decay({ alpha: 15, beta: 5 }, { alpha: 5, beta: 5 })).toEqual({ alpha: 14.7, beta: 5 });
  });
  it("sigma shrinks with evidence", () => {
    expect(sigma({ alpha: 50, beta: 50 })).toBeLessThan(sigma({ alpha: 5, beta: 5 }));
  });
  it("auto-suspend needs n >= 5 and mean < 0.35", () => {
    expect(shouldSuspend({ alpha: 3, beta: 7 }, 5)).toBe(true);
    expect(shouldSuspend({ alpha: 3, beta: 7 }, 4)).toBe(false);
    expect(shouldSuspend({ alpha: 3.5, beta: 6.5 }, 9)).toBe(false);
  });
  it("outcome labels at ±0.25%", () => {
    expect(labelOutcome(0.0026, "DEADLINE", 3, 3)).toBe("WIN");
    expect(labelOutcome(0.0025, "DEADLINE", 3, 3)).toBe("FLAT");
    expect(labelOutcome(-0.0026, "STOP_LOSS", 1, 3)).toBe("LOSS");
    expect(labelOutcome(0.001, "END_OF_PILOT", 1, 3)).toBe("UNRESOLVED");
    expect(labelOutcome(0.01, "END_OF_PILOT", 1, 3)).toBe("WIN");
    expect(labelOutcome(-0.01, "END_OF_PILOT", 1, 3)).toBe("LOSS");
    expect(labelOutcome(0.001, "END_OF_PILOT", 3, 3)).toBe("FLAT");
  });
  it("weights and P&L", () => {
    expect(outcomeWeight("UNRESOLVED")).toBe(0.5);
    expect(outcomeWeight("WIN")).toBe(1);
    expect(realisedPnl(48.34, 50.76, 132)).toEqual({ usd: 319.44, pct: 0.05006 });
    expect(thesisProvedOut(0.03, "TAKE_PROFIT")).toBe(true);
    expect(thesisProvedOut(0.03, "THESIS_INVALIDATED")).toBe(false);
    expect(thesisProvedOut(0.001, "DEADLINE")).toBe(false);
  });
});

describe("exchange calendar (§22.3, INV-5)", () => {
  const cal = buildNyseCalendar("2026-12-01", "2027-01-31");
  it("skips weekends and holidays", () => {
    expect(isTradingDay(cal, "2026-12-19")).toBe(false);
    expect(isTradingDay(cal, "2026-12-25")).toBe(false);
    expect(isTradingDay(cal, "2027-01-01")).toBe(false);
    expect(cal.find((s) => s.date === "2026-12-24")!.isEarlyClose).toBe(true);
  });
  it("Mon 14 Dec + 3 sessions = Thu 17 Dec", () => expect(plannedExitDate(cal, "2026-12-14", 3, "2026-12-18")).toBe("2026-12-17"));
  it("§33.2 entry Wed 16 Dec, max_hold 3 -> planned exit Fri 18 Dec (clamped to the pilot end)", () => {
    expect(addTradingDays(cal, "2026-12-16", 3)).toBe("2026-12-21");
    expect(plannedExitDate(cal, "2026-12-16", 3, "2026-12-18")).toBe("2026-12-18");
  });
  it("Thu 17 Dec -> clamped to Fri 18 Dec", () => expect(plannedExitDate(cal, "2026-12-17", 3, "2026-12-18")).toBe("2026-12-18"));
  it("holidays are not counted: Wed 23 Dec + 2 = Mon 28 Dec (Christmas skipped)", () => expect(addTradingDays(cal, "2026-12-23", 2)).toBe("2026-12-28"));
  it("hold is hard-capped at 3 even if policy says more", () => expect(plannedExitDate(cal, "2026-12-01", 9, "2027-01-31")).toBe("2026-12-04"));
  it("hold below 1 is raised to 1", () => expect(plannedExitDate(cal, "2026-12-01", 0, "2027-01-31")).toBe("2026-12-02"));
  it("calendar too short -> pilot end", () => expect(plannedExitDate(cal, "2027-01-29", 3, "2027-02-05")).toBe("2027-02-05"));
  it("non-trading entry date throws", () => {
    expect(() => addTradingDays(cal, "2026-12-19", 1)).toThrow(CalendarError);
    expect(() => plannedExitDate(cal, "2026-12-19", 1, "2026-12-31")).toThrow(CalendarError);
  });
  it("invalid n throws", () => expect(() => addTradingDays(cal, "2026-12-14", -1)).toThrow(CalendarError));
  it("holding sessions", () => {
    expect(holdingSessions(cal, "2026-12-14", "2026-12-14")).toBe(0);
    expect(holdingSessions(cal, "2026-12-17", "2026-12-21")).toBe(2);
    expect(() => holdingSessions(cal, "2026-12-15", "2026-12-14")).toThrow(CalendarError);
  });
  it("market state and DST-correct session times", () => {
    const s = marketState(cal, new Date("2026-12-16T15:00:00Z"));
    expect(s.isOpen).toBe(true);
    expect(s.minutesSinceOpen).toBe(30);
    expect(marketState(cal, new Date("2026-12-19T15:00:00Z")).session).toBeNull();
    expect(marketState(cal, new Date("2026-12-16T21:00:00Z")).isOpen).toBe(false);
    const july = buildNyseCalendar("2027-07-06", "2027-07-06")[0]!;
    expect(july.openAt.toISOString()).toBe("2027-07-06T13:30:00.000Z");
  });
  it("pilot progress", () => {
    expect(pilotProgress(cal, "2026-12-14", "2026-12-18", "2026-12-16")).toEqual({ sessionIndex: 3, totalSessions: 5, entrySessionsTotal: 4, entrySessionsElapsed: 2 });
    expect(pilotProgress(cal, "2026-12-14", "2026-12-18", "2026-12-21").entrySessionsElapsed).toBe(4);
    expect(pilotProgress(cal, "2026-12-14", "2026-12-18", "2026-12-12").sessionIndex).toBe(0);
    expect(sessionsInRange(cal, "2026-12-14", "2026-12-18")).toHaveLength(5);
  });
});

describe("exit decisions (§22)", () => {
  const base: ExitInputs = {
    symbol: "HLCN", sector: "Healthcare", plannedExitDate: "2026-12-18", recomputedExitDate: "2026-12-18", tradingDate: "2026-12-16", pilotEndDate: "2026-12-18",
    minutesToClose: 120, marketOpen: true, positionValue: 6_000, equity: 100_000, contradicting: [],
    policy: { blocked_tickers: [], blocked_sectors: [], thesis_invalidation_confidence: 0.75, position_cap_eval_pct: 0.095, max_position_pct: 0.1 },
  };
  const ex = (o: Partial<ExitInputs>) => decideExit({ ...base, ...o, policy: { ...base.policy, ...(o.policy ?? {}) } });
  it("nothing to do mid-hold", () => expect(ex({})).toBeNull());
  it("market closed -> no action", () => expect(ex({ marketOpen: false, tradingDate: "2026-12-18", minutesToClose: 10 })).toBeNull());
  it("final day pre-close -> END_OF_PILOT (INV-6)", () => expect(ex({ tradingDate: "2026-12-18", minutesToClose: 15 })?.reason).toBe("END_OF_PILOT"));
  it("final day but not yet pre-close -> wait", () => expect(ex({ tradingDate: "2026-12-18", minutesToClose: 60 })).toBeNull());
  it("deadline day pre-close -> DEADLINE (INV-5)", () => expect(ex({ plannedExitDate: "2026-12-17", recomputedExitDate: "2026-12-17", tradingDate: "2026-12-17", minutesToClose: 20 })?.reason).toBe("DEADLINE"));
  it("bearish contradiction above 0.75 -> THESIS_INVALIDATED", () => {
    const d = ex({ contradicting: [{ newsId: "x", direction: "BEARISH", confidence: 0.8, matchesInvalidation: false }] });
    expect(d).toMatchObject({ reason: "THESIS_INVALIDATED", triggerNewsId: "x" });
  });
  it("bearish at 0.62 -> hold (as with the seeded HLCN patent item)", () => expect(ex({ contradicting: [{ newsId: "x", direction: "BEARISH", confidence: 0.62, matchesInvalidation: false }] })).toBeNull());
  it("low confidence but matching the stated invalidation condition -> exit", () => expect(ex({ contradicting: [{ newsId: "x", direction: "BEARISH", confidence: 0.5, matchesInvalidation: true }] })?.reason).toBe("THESIS_INVALIDATED"));
  it("bullish news never triggers an exit", () => expect(ex({ contradicting: [{ newsId: "x", direction: "BULLISH", confidence: 0.99, matchesInvalidation: true }] })).toBeNull());
  it("blocked sector or ticker -> DIRECTIVE", () => {
    expect(ex({ policy: { ...base.policy, blocked_sectors: ["Healthcare"] } })?.reason).toBe("DIRECTIVE");
    expect(ex({ policy: { ...base.policy, blocked_tickers: ["hlcn"] } })?.reason).toBe("DIRECTIVE");
  });
  it("shortened hold -> DIRECTIVE on the new deadline", () => expect(ex({ recomputedExitDate: "2026-12-16" })?.reason).toBe("DIRECTIVE"));
  it("drift above 10% -> RISK_TRIM sells only the excess down to 9.5%", () => expect(ex({ positionValue: 10_400 })).toMatchObject({ reason: "RISK_TRIM", sellValue: 900 }));
  it("exactly 10% -> no trim", () => expect(ex({ positionValue: 10_000 })).toBeNull());
});
