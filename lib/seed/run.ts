/**
 * Seed. `seedIfEmpty` runs at boot on PGlite (zero-credential demo) and from `npm run seed`.
 *
 * The demo week is NOT hand-typed output: the script in fixtures.ts is replayed chronologically through the
 * production scorer, pacing governor, sizer, risk gate, calendar and Beta trust engine. If any scripted trade
 * would not pass the real gate, seeding fails loudly -- the demo cannot show a decision the system would not make.
 */
import { createHash } from "node:crypto";
import { buildNyseCalendar, holdingSessions, pilotProgress, plannedExitDate, sessionFor, type Session } from "@/lib/broker/calendar";
import type { Db, Queryable } from "@/lib/db/client";
import { checkPreconditions, scoreCandidate, type ScoreBreakdown } from "@/lib/decision/score";
import { pacing } from "@/lib/decision/pacing";
import { env, type Env } from "@/lib/env";
import { PROMPT_VERSIONS } from "@/lib/llm/prompts";
import { log } from "@/lib/log";
import { DEFAULT_POLICY, type PolicyParams } from "@/lib/policy/schema";
import { describeChange, validateDirective } from "@/lib/policy/validator";
import { evaluate, type GateResult } from "@/lib/risk/gate";
import { sizePosition, type SizingResult } from "@/lib/risk/sizing";
import { CANDIDATES, DIRECTIVES, MACRO_ITEMS, type CandidateSpec, type ExitSpec, type Src } from "@/lib/seed/fixtures";
import { SOURCES, seedReference } from "@/lib/seed/reference";
import { UNIVERSE, UNIVERSE_BY_SYMBOL, hashString, prng, simulatedPrice } from "@/lib/seed/universe";
import { decay, labelOutcome, mean, outcomeWeight, priorFor, realisedPnl, reward, thesisProvedOut, update, type BetaState } from "@/lib/trust/beta";
import { ET, zonedDate, zonedToUtc } from "@/lib/time";

// ------------------------------------------------------------------------------------------------ public API

export async function seedIfEmpty(db: Db): Promise<boolean> {
  const r = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM policies`);
  if (r[0]?.n) return false;
  await seed(db, { demo: true });
  return true;
}

export async function seed(db: Db, opts: { demo: boolean }): Promise<void> {
  const e = env();
  const t0 = Date.now();
  await db.tx(async (q) => {
    await seedReference(q, { demo: opts.demo, pilotStart: e.pilot.startDate, pilotEnd: e.pilot.endDate, initialCapital: e.pilot.initialCapital, familyCount: e.pilot.familyCount });
    if (opts.demo) await seedDemoWeek(q, e);
  });
  log.info("seed.done", { demo: opts.demo, ms: Date.now() - t0 });
}

// ------------------------------------------------------------------------------------------------ helpers

/** The instant the demo week is written up to (Fri 18 Dec 11:40 ET, the default FAKE_NOW). */
export const SEED_NOW = new Date("2026-12-18T16:40:00Z");
const PILOT_START = "2026-12-14";
const PILOT_END = "2026-12-18";

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
export function uid(key: string): string {
  const h = sha1(`nightwatch-seed:${key}`);
  const variant = (8 | (parseInt(h[16]!, 16) & 3)).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const D = (day: number) => `2026-12-${String(day).padStart(2, "0")}`;
const at = (day: number, time: string) => zonedToUtc(D(day), time, ET);
const plus = (d: Date, sec: number) => new Date(d.getTime() + sec * 1000);
const c2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const iso = (d: Date) => d.toISOString();
const J = (x: unknown) => JSON.stringify(x);

function pgArray(a: (string | number)[]): string {
  return `{${a.map((x) => (typeof x === "number" ? String(x) : `"${String(x).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)).join(",")}}`;
}

type Row = Record<string, unknown>;
async function insertMany(q: Queryable, table: string, rows: Row[], chunk = 150): Promise<void> {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]!);
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const values = part.map((r) => `(${cols.map((c) => {
      const v = r[c];
      params.push(v instanceof Date ? v.toISOString() : v === undefined ? null : v);
      return `$${params.length}`;
    }).join(",")})`);
    await q.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${values.join(",")}`, params);
  }
}

/** Trade-cycle cadence (20:05-02:00 IST = 09:35-15:30 ET, every 15 min). */
const CYCLE_SLOTS = Array.from({ length: 24 }, (_, i) => {
  const m = 9 * 60 + 35 + 15 * i;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
});
function cycleSlot(day: number, time: string): Date {
  const s = CYCLE_SLOTS.find((x) => x >= time) ?? CYCLE_SLOTS[CYCLE_SLOTS.length - 1]!;
  return at(day, s);
}
/** Exit-sweep cadence: quarter hours. */
function sweepSlot(day: number, time: string): Date {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const mm = Math.ceil(m / 15) * 15;
  const total = h * 60 + mm;
  return at(day, `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`);
}

/** SPY closes for the demo week (11 Dec = pre-pilot close); intraday path interpolates with a gentle wiggle. */
const SPY_CLOSES: Record<string, number> = { "2026-12-11": 612.4, "2026-12-14": 614.85, "2026-12-15": 612.98, "2026-12-16": 616.7, "2026-12-17": 615.42, "2026-12-18": 616.1 };
function spyAt(t: Date, cal: Session[]): number {
  const date = zonedDate(t, ET);
  const days = Object.keys(SPY_CLOSES).sort();
  const idx = days.indexOf(date);
  if (idx <= 0) return SPY_CLOSES[days[Math.max(0, days.filter((d) => d <= date).length - 1)]!]!;
  const prev = SPY_CLOSES[days[idx - 1]!]!;
  const close = SPY_CLOSES[date]!;
  const s = sessionFor(cal, date);
  if (!s) return prev;
  const frac = Math.min(1, Math.max(0, (t.getTime() - s.openAt.getTime()) / (s.closeAt.getTime() - s.openAt.getTime())));
  return c2(prev + (close - prev) * frac + prev * 0.0012 * Math.sin(frac * Math.PI * 3 + idx) * Math.sin(frac * Math.PI));
}

// ------------------------------------------------------------------------------------------------ simulation types

interface SimTrade {
  spec: CandidateSpec;
  id: string;
  symbol: string;
  sector: string;
  qty: number;
  entryFill: number;
  entryAt: Date;
  entryDate: string;
  exitAt: Date | null;
  exitPrice: number | null;
  exit: ExitSpec | null;
  contributors: Src[];
  sizing: SizingResult;
  clientOrderId: string;
  entryOrderId: string;
  exitOrderId: string | null;
  policyVersion: number;
  maxHold: number;
  takeProfitPct: number;
  closed: boolean;
  row: Row;
}

// ------------------------------------------------------------------------------------------------ the demo week

async function seedDemoWeek(q: Queryable, e: Env): Promise<void> {
  const initial = e.pilot.initialCapital;
  const cal = buildNyseCalendar("2026-12-01", "2027-01-31");
  const committee = e.directiveAllowlist[0] ?? "committee@example.com";
  const sysAddr = e.resend.systemAddress;

  const srcRows = await q.query<{ id: number; name: string; tier: string }>(`SELECT id, name, tier FROM sources ORDER BY id`);
  const srcId = (i: Src) => srcRows.find((r) => r.name === SOURCES[i].name)!.id;
  const srcName = (i: Src) => SOURCES[i].name;

  // Trust state per source index
  const trust = new Map<Src, BetaState & { obs: number }>();
  for (let i = 0; i < SOURCES.length; i++) {
    const p = priorFor(SOURCES[i]!.tier);
    trust.set(i as Src, { alpha: p.alpha, beta: p.beta, obs: 0 });
  }

  // Outputs
  const news: Row[] = [];
  const dupNews: Row[] = [];
  const analyses: Row[] = [];
  const candidates: Row[] = [];
  const orders: Row[] = [];
  const riskEvents: Row[] = [];
  const history: Row[] = [];
  const policies: Row[] = [];
  const inbound: Row[] = [];
  const outbound: Row[] = [];
  const audit: Row[] = [];
  const trades: SimTrade[] = [];

  // Policy timeline
  let policy: PolicyParams = { ...DEFAULT_POLICY };
  let version = 1;
  policies.push({ version: 1, params: J(policy), effective_from: new Date("2026-12-13T00:00:00Z"), active: false, derived_from: null, change_summary: "Committee baseline (PRD Appendix C).", source_email_id: null, created_at: new Date("2026-12-13T00:00:00Z") });
  audit.push({ occurred_at: new Date("2026-12-13T00:00:00Z"), actor: "SYSTEM", action: "POLICY_ACTIVATED", entity_type: "policy", entity_id: "1", before_state: null, after_state: J({ version: 1 }), run_id: null });

  // ---------------------------------------------------------------- portfolio arithmetic
  function priceAt(tr: SimTrade, t: Date): number {
    if (!tr.exitAt) return c2(simulatedPrice(tr.symbol, t) * (tr.entryFill / simulatedPrice(tr.symbol, tr.entryAt)));
    const span = tr.exitAt.getTime() - tr.entryAt.getTime();
    const frac = Math.min(1, Math.max(0, (t.getTime() - tr.entryAt.getTime()) / span));
    const wiggle = tr.entryFill * 0.006 * Math.sin(Math.PI * frac) * Math.sin(hashString(tr.symbol) % 7 + t.getTime() / 2_220_000);
    return c2(tr.entryFill + (tr.exitPrice! - tr.entryFill) * frac + wiggle);
  }
  function book(t: Date) {
    let realised = 0;
    let openCost = 0;
    let mv = 0;
    const pos: { tr: SimTrade; price: number; value: number }[] = [];
    for (const tr of trades) {
      if (tr.entryAt > t) continue;
      if (tr.exitAt && tr.exitAt <= t) {
        realised += (tr.exitPrice! - tr.entryFill) * tr.qty;
        continue;
      }
      openCost += tr.entryFill * tr.qty;
      const price = priceAt(tr, t);
      mv += price * tr.qty;
      pos.push({ tr, price, value: price * tr.qty });
    }
    const cash = c2(initial + realised - openCost);
    return { cash, mv: c2(mv), equity: c2(cash + mv), realised: c2(realised), pos };
  }

  // ---------------------------------------------------------------- news writers
  function addNews(key: string, src: Src, publishedAt: Date, symbols: string[], headline: string, body: string, extra: Partial<Row> = {}): string {
    const id = uid(`${key}:news`);
    const externalId = `sim-${SOURCES[src].publisher_key}-${key.toLowerCase()}`;
    const method = src === 0 ? "CIK" : src === 1 ? "PROVIDER" : src === 6 ? "PROVIDER" : src === 5 ? "DICTIONARY" : "REGEX";
    const row: Row = {
      id, source_id: srcId(src), external_id: externalId, content_hash: sha1(`${src}|${headline.toLowerCase()}`), headline, body_excerpt: body,
      url: `/evidence/ext/${externalId}`, publisher: srcName(src), published_at: publishedAt, ingested_at: plus(publishedAt, 150 + (hashString(key) % 90)),
      symbols: pgArray(symbols), resolution_method: method, resolution_conf: method === "DICTIONARY" ? 0.8 : method === "REGEX" ? 0.9 : 1,
      duplicate_of: null, status: "ANALYSED", discard_reason: null, raw: J({ simulated: true, key }), run_id: uid(`job:news-poll:${key}`), ...extra,
    };
    (row.duplicate_of ? dupNews : news).push(row);
    return id;
  }
  function addAnalysis(key: string, newsId: string, createdAt: Date, a: { event: string; direction: string; conf: number; mag: string; mat: number; sym: string | null; cs: boolean; pricedIn: boolean; rationale: string; risk?: string | null; invalidation?: string | null }): string {
    const id = uid(`${key}:analysis`);
    const r = prng(hashString(key));
    analyses.push({
      id, news_id: newsId, event_type: a.event, direction: a.direction, confidence: a.conf, magnitude_band: a.mag, materiality: a.mat, primary_symbol: a.sym,
      is_company_specific: a.cs, already_priced_in: a.pricedIn, rationale: a.rationale, thesis_risk: a.risk ?? null, invalidation_condition: a.invalidation ?? null,
      model: e.gemini.modelFast, prompt_version: PROMPT_VERSIONS.CLASSIFY, tokens_in: 820 + Math.floor(r() * 520), tokens_out: 150 + Math.floor(r() * 110), latency_ms: 700 + Math.floor(r() * 1700), created_at: createdAt,
    });
    return id;
  }

  // ---------------------------------------------------------------- event queue
  type Ev = { t: Date; kind: "candidate"; spec: CandidateSpec; seq: number } | { t: Date; kind: "macro"; item: (typeof MACRO_ITEMS)[number] } | { t: Date; kind: "decay"; day: number } | { t: Date; kind: "directive-applied" } | { t: Date; kind: "directive-refused" } | { t: Date; kind: "policy-v3" };
  const events: Ev[] = [];
  const slotCount = new Map<number, number>();
  CANDIDATES.forEach((spec, i) => {
    const slot = cycleSlot(spec.day, spec.time);
    const n = slotCount.get(slot.getTime()) ?? 0;
    slotCount.set(slot.getTime(), n + 1);
    events.push({ t: plus(slot, 20 + n * 4), kind: "candidate", spec, seq: i });
  });
  for (const m of MACRO_ITEMS) events.push({ t: at(m.day, m.time), kind: "macro", item: m });
  for (const d of [14, 15, 16, 17]) events.push({ t: at(d, "16:20"), kind: "decay", day: d });
  events.push({ t: at(DIRECTIVES.applied.day, DIRECTIVES.applied.time), kind: "directive-applied" });
  events.push({ t: at(DIRECTIVES.refused.day, DIRECTIVES.refused.time), kind: "directive-refused" });
  events.push({ t: at(16, "16:30"), kind: "policy-v3" });
  events.sort((a, b) => a.t.getTime() - b.t.getTime());

  const pendingExits: SimTrade[] = [];
  function flushExits(upTo: Date) {
    pendingExits.sort((a, b) => a.exitAt!.getTime() - b.exitAt!.getTime());
    while (pendingExits.length && pendingExits[0]!.exitAt! <= upTo) closeTrade(pendingExits.shift()!);
  }

  // ---------------------------------------------------------------- exits
  function closeTrade(tr: SimTrade) {
    const x = tr.exit!;
    const exitAt = tr.exitAt!;
    const exitDate = zonedDate(exitAt, ET);
    const pnl = realisedPnl(tr.entryFill, tr.exitPrice!, tr.qty);
    const held = holdingSessions(cal, tr.entryDate, exitDate);
    const label = labelOutcome(pnl.pct, x.reason, held, tr.maxHold);
    const rw = reward(pnl.pct, tr.takeProfitPct);
    const w = outcomeWeight(label);
    for (const s of tr.contributors) {
      const before = trust.get(s)!;
      const after = update(before, rw, w);
      history.push({
        source_id: srcId(s), trade_id: tr.id, reward: rw, alpha_before: before.alpha, beta_before: before.beta, alpha_after: after.alpha, beta_after: after.beta,
        score_before: mean(before), score_after: mean(after), reason: "TRADE_CLOSED", decay_date: null, created_at: plus(exitAt, 40),
      });
      trust.set(s, { ...after, obs: before.obs + 1 });
    }
    const exitOrderId = uid(`${tr.spec.key}:exit-order`);
    const bracket = x.reason === "TAKE_PROFIT" || x.reason === "STOP_LOSS";
    const cid = bracket ? `${tr.clientOrderId}-${x.reason === "TAKE_PROFIT" ? "tp" : "sl"}` : `nw-exit-${tr.id}`;
    orders.push({
      id: exitOrderId, trade_id: tr.id, client_order_id: cid, broker_order_id: `fake-${sha1(cid).slice(0, 12)}`, symbol: tr.symbol, side: "sell",
      type: x.reason === "TAKE_PROFIT" ? "limit" : x.reason === "STOP_LOSS" ? "stop" : "market", qty: tr.qty,
      limit_price: x.reason === "TAKE_PROFIT" ? tr.sizing.takeProfitPrice : null, order_class: bracket ? "bracket_leg" : "simple", status: "FILLED", filled_qty: tr.qty,
      filled_avg_price: tr.exitPrice, reject_reason: null, submitted_at: bracket ? tr.entryAt : plus(exitAt, -2), filled_at: exitAt,
      raw_request: J(bracket ? { leg: x.reason } : { type: "market", time_in_force: "day", reason: x.reason }), raw_response: J({ simulated: true }), policy_version: version, run_id: null, created_at: bracket ? tr.entryAt : plus(exitAt, -2),
    });
    Object.assign(tr.row, {
      status: "CLOSED", exit_order_id: exitOrderId, exit_price: tr.exitPrice, exit_at: exitAt, exit_reason: x.reason,
      realised_pnl_usd: pnl.usd, realised_pnl_pct: pnl.pct, holding_sessions: held, outcome_label: label, reward: rw, thesis_proved_out: thesisProvedOut(pnl.pct, x.reason),
    });
    tr.closed = true;
    tr.exitOrderId = exitOrderId;
    if (x.reason === "DIRECTIVE") {
      riskEvents.push({ candidate_id: null, trade_id: tr.id, symbol: tr.symbol, rule: "DIRECTIVE_EXIT", passed: true, breach: false, computed: J({ sector: tr.sector, blocked_sectors: policy.blocked_sectors, policy_version: version }), policy_version: version, run_id: null, created_at: exitAt });
    }
    audit.push({ occurred_at: plus(exitAt, 5), actor: "SYSTEM", action: "TRADE_CLOSED", entity_type: "trade", entity_id: tr.id, before_state: J({ status: "OPEN" }), after_state: J({ status: "CLOSED", exit_reason: x.reason, pnl_usd: pnl.usd, pnl_pct: pnl.pct, outcome: label }), run_id: null });
  }

  // ---------------------------------------------------------------- candidates
  function handleCandidate(spec: CandidateSpec, t: Date) {
    const asset = UNIVERSE_BY_SYMBOL.get(spec.sym);
    if (!asset) throw new Error(`seed: unknown symbol ${spec.sym}`);
    const published = plus(t, -spec.age * 60);
    const date = zonedDate(t, ET);
    const contributors: Src[] = [spec.src, ...(spec.also ?? [])];
    const newsId = addNews(spec.key, spec.src, published, [spec.sym], spec.headline, spec.body);
    (spec.also ?? []).forEach((s, i) => {
      const h = s === 5 ? `ICYMI: ${spec.headline}` : `${asset.name} (${spec.sym}) shares in focus: ${spec.headline.split(":").pop()!.trim()}`;
      addNews(`${spec.key}-dup${i}`, s, plus(published, 240 + i * 120), [spec.sym], h, spec.body, { duplicate_of: newsId, status: "DISCARDED", discard_reason: "DUPLICATE" });
    });
    const direction = spec.direction ?? "BULLISH";
    const cs = spec.companySpecific ?? true;
    const pricedIn = spec.pricedIn ?? false;
    const analysisId = addAnalysis(spec.key, newsId, plus(published, 300), {
      event: spec.event, direction, conf: spec.conf, mag: spec.mag, mat: spec.mat, sym: spec.sym, cs, pricedIn, rationale: spec.rationale, risk: spec.risk, invalidation: spec.invalidation,
    });

    const candidateId = uid(`${spec.key}:candidate`);
    const runId = uid(`job:trade-cycle:${iso(cycleSlot(spec.day, spec.time))}`);
    const analysis = { event_type: spec.event, direction, confidence: spec.conf, magnitude_band: spec.mag, materiality: spec.mat, is_company_specific: cs, already_priced_in: pricedIn };
    const base: Row = { id: candidateId, news_id: newsId, analysis_id: analysisId, symbol: spec.sym, policy_version: version, run_id: runId, created_at: t };
    const reject = (reason: string, extra: Row = {}) => {
      if (spec.exit) throw new Error(`seed: scripted trade ${spec.key} ${spec.sym} was rejected (${reason}) ${JSON.stringify(extra.score_breakdown ?? "")}`);
      candidates.push({ score: null, score_breakdown: null, gate_summary: null, sizing: null, ...base, decision: "REJECTED", reject_reason: reason, ...extra });
    };

    const pre = checkPreconditions(analysis, spec.age, policy, { isBroadEtf: !!asset.isEtf && !asset.leveraged });
    if (pre.length) return reject(pre[0]!, { score_breakdown: J({ preconditions_failed: pre }) });

    const trustVals = contributors.map((s) => mean(trust.get(s)!));
    const progress = pilotProgress(cal, PILOT_START, PILOT_END, date);
    const pace = pacing({ tradesOpened: trades.length, entrySessionsElapsed: progress.entrySessionsElapsed, entrySessionsTotal: progress.entrySessionsTotal }, policy);
    const sb: ScoreBreakdown = scoreCandidate({
      analysis, ageMinutes: spec.age, sourceTrust: trustVals, priorTheses: 0,
      liquidity: { lastPrice: asset.price, avgVolume20d: asset.avgVolume, spreadBps: asset.spreadBps, resolutionConf: spec.src === 5 ? 0.8 : 1 },
    }, policy.score_weights);
    const breakdown = { ...sb, tau_effective: pace.tauEffective, pacing: pace, source_trust: Object.fromEntries(contributors.map((s, i) => [srcName(s), trustVals[i]])) };
    if (sb.score < pace.tauEffective) return reject("BELOW_THRESHOLD", { score: sb.score, score_breakdown: J(breakdown) });

    const b = book(t);
    const existing = b.pos.filter((p) => p.tr.symbol === spec.sym).reduce((s, p) => s + p.value, 0);
    const sectorValue = b.pos.filter((p) => p.tr.sector === asset.sector).reduce((s, p) => s + p.value, 0);
    const last = simulatedPrice(spec.sym, t);
    const ask = c2(last * (1 + asset.spreadBps / 20_000));
    const sizing = sizePosition({ score: sb.score, tauEffective: pace.tauEffective, equity: b.equity, cash: b.cash, buyingPower: 2 * b.cash, existingPositionValue: existing, sectorValue, lastPrice: last, ask, policy });
    const sizingJson = J({ ...sizing, equity: b.equity, cash: b.cash, last_price: last, ask });
    if (!sizing.ok) return reject(sizing.reason ?? "SIZING", { score: sb.score, score_breakdown: J(breakdown), sizing: sizingJson });

    const session = sessionFor(cal, date)!;
    const openBook = book(plus(session.openAt, -1));
    const tradeId = uid(`${spec.key}:trade`);
    const gate: GateResult = evaluate({
      candidate: { newsId, analysisId, thesis: spec.rationale, symbol: spec.sym, sector: asset.sector },
      order: { qty: sizing.qty, limitPrice: sizing.limitPrice, notional: sizing.actualNotional },
      account: { equity: b.equity, cash: b.cash, buyingPower: 2 * b.cash, equityAtSessionOpen: openBook.equity, initialCapital: initial },
      positions: b.pos.map((p) => ({ symbol: p.tr.symbol, marketValue: p.value, sector: p.tr.sector })),
      liveSymbols: b.pos.map((p) => p.tr.symbol),
      asset: {
        exists: true, tradable: asset.tradable !== false && !asset.otc, status: "active", exchange: asset.exchange, isOtc: !!asset.otc, leveragedOrInverse: !!asset.leveraged,
        lastPrice: last, avgVolume20d: asset.avgVolume, spreadBps: asset.spreadBps, quoteAvailable: true, halted: false,
      },
      policy, policyVersion: version,
      clock: { now: t, isOpen: t >= session.openAt && t < session.closeAt, sessionOpen: session.openAt, sessionClose: session.closeAt, tradingDate: date, pilotStartDate: PILOT_START, pilotEndDate: PILOT_END },
      system: { tradingEnabled: true, entriesHaltedUntil: null },
    });
    const gateJson = J({ allowed: gate.allowed, failed: gate.failed, binding: gate.binding, rule_results: gate.rule_results, computed_values: gate.computed_values });
    for (const rr of gate.rule_results) {
      riskEvents.push({ candidate_id: candidateId, trade_id: gate.allowed ? tradeId : null, symbol: spec.sym, rule: rr.rule, passed: rr.passed, breach: false, computed: J({ name: rr.name, utilisation: rr.utilisation ?? null, note: rr.note ?? null, ...rr.computed }), policy_version: version, run_id: runId, created_at: t });
    }
    if (!gate.allowed) return reject(gate.failed[0]!, { score: sb.score, score_breakdown: J(breakdown), gate_summary: gateJson, sizing: sizingJson });
    if (!spec.exit) throw new Error(`seed: ${spec.key} ${spec.sym} was scripted as a rejection but passed every check`);

    // ---- trade
    candidates.push({ ...base, score: sb.score, score_breakdown: J(breakdown), decision: "TRADED", reject_reason: null, gate_summary: gateJson, sizing: sizingJson });
    const entryFill = sizing.limitPrice;
    const clientOrderId = `nw-${date.replace(/-/g, "")}-${spec.sym}-${sha1(`${newsId}|${spec.sym}|${version}`).slice(0, 10)}`;
    const entryOrderId = uid(`${spec.key}:entry-order`);
    const fillAt = plus(t, 3);
    orders.push({
      id: entryOrderId, trade_id: tradeId, client_order_id: clientOrderId, broker_order_id: `fake-${sha1(clientOrderId).slice(0, 12)}`, symbol: spec.sym, side: "buy", type: "limit",
      qty: sizing.qty, limit_price: sizing.limitPrice, order_class: "bracket", status: "FILLED", filled_qty: sizing.qty, filled_avg_price: entryFill, reject_reason: null,
      submitted_at: plus(t, 1), filled_at: fillAt,
      raw_request: J({ symbol: spec.sym, qty: sizing.qty, side: "buy", type: "limit", time_in_force: "day", limit_price: sizing.limitPrice, order_class: "bracket", take_profit: { limit_price: sizing.takeProfitPrice }, stop_loss: { stop_price: sizing.stopLossPrice }, client_order_id: clientOrderId }),
      raw_response: J({ simulated: true }), policy_version: version, run_id: runId, created_at: t,
    });
    const plannedExit = plannedExitDate(cal, date, policy.max_hold_trading_days, PILOT_END);
    const x = spec.exit === "OPEN" ? null : spec.exit;
    let exitAt: Date | null = null;
    let exitPrice: number | null = null;
    let exitNewsId: string | null = null;
    if (x) {
      if (x.reason === "TAKE_PROFIT") {
        exitAt = at(x.day, x.time);
        exitPrice = sizing.takeProfitPrice;
      } else if (x.reason === "STOP_LOSS") {
        exitAt = at(x.day, x.time);
        exitPrice = c2(sizing.stopLossPrice - entryFill * 0.0006);
      } else {
        exitAt = plus(sweepSlot(x.day, x.time), 25);
        exitPrice = c2(entryFill * (1 + (x.pct ?? 0)));
      }
      if (zonedDate(exitAt, ET) > plannedExit) throw new Error(`seed: ${spec.key} exits after its planned exit date ${plannedExit}`);
      if (x.news) {
        const nPub = plus(exitAt, -x.news.minutesBefore * 60);
        exitNewsId = addNews(`${spec.key}-exit`, x.news.src, nPub, [spec.sym], x.news.headline, x.news.body);
        addAnalysis(`${spec.key}-exit`, exitNewsId, plus(nPub, 280), {
          event: x.news.event, direction: "BEARISH", conf: x.news.conf, mag: "MODERATE", mat: 0.8, sym: spec.sym, cs: true, pricedIn: false,
          rationale: `Contradicts the open ${spec.sym} thesis. The original invalidation condition was: "${spec.invalidation}". Confidence ${x.news.conf.toFixed(2)} clears the ${policy.thesis_invalidation_confidence.toFixed(2)} bar for an early exit.`,
          invalidation: null,
        });
      }
    }
    const row: Row = {
      id: tradeId, symbol: spec.sym, side: "LONG", status: "OPEN", news_id: newsId, analysis_id: analysisId, candidate_id: candidateId,
      source_ids: pgArray(contributors.map(srcId)), thesis: spec.rationale, news_url: `/evidence/ext/sim-${SOURCES[spec.src].publisher_key}-${spec.key.toLowerCase()}`,
      invalidation_condition: spec.invalidation ?? null, sector: asset.sector, score_at_entry: sb.score, score_breakdown: J(breakdown),
      source_trust_at_entry: J(Object.fromEntries(contributors.map((s, i) => [srcName(s), trustVals[i]]))), policy_version: version, qty: sizing.qty,
      entry_order_id: entryOrderId, entry_price: entryFill, entry_at: fillAt, entry_notional: c2(entryFill * sizing.qty), equity_at_entry: b.equity,
      take_profit_price: sizing.takeProfitPrice, stop_loss_price: sizing.stopLossPrice, planned_exit_date: plannedExit,
      exit_order_id: null, exit_price: null, exit_at: null, exit_reason: null, exit_news_id: exitNewsId, realised_pnl_usd: null, realised_pnl_pct: null,
      holding_sessions: null, outcome_label: null, reward: null, thesis_proved_out: null, run_id: runId, created_at: t,
    };
    const tr: SimTrade = {
      spec, id: tradeId, symbol: spec.sym, sector: asset.sector, qty: sizing.qty, entryFill, entryAt: fillAt, entryDate: date, exitAt, exitPrice, exit: x,
      contributors, sizing, clientOrderId, entryOrderId, exitOrderId: null, policyVersion: version, maxHold: policy.max_hold_trading_days, takeProfitPct: policy.take_profit_pct, closed: false, row,
    };
    trades.push(tr);
    if (x) pendingExits.push(tr);
    audit.push({ occurred_at: plus(t, 4), actor: "SYSTEM", action: "TRADE_OPENED", entity_type: "trade", entity_id: tradeId, before_state: null, after_state: J({ symbol: spec.sym, qty: sizing.qty, price: entryFill, score: sb.score, tau: pace.tauEffective, binding: gate.binding }), run_id: runId });
  }

  // ---------------------------------------------------------------- directives
  function handleDirective(kind: "applied" | "refused", t: Date) {
    const d = DIRECTIVES[kind];
    const inboundId = uid(`inbound:${kind}`);
    const v = validateDirective({ changes: d.changes, forbidden: d.forbidden }, { current: policy, baseline: DEFAULT_POLICY, knownSymbols: new Set(UNIVERSE.map((u) => u.symbol)), knownSources: new Set(SOURCES.map((s) => s.name)) });
    const expected = kind === "applied" ? "APPLY" : "REFUSED";
    if (v.outcome !== expected) throw new Error(`seed: directive ${kind} validated as ${v.outcome}, expected ${expected}`);
    const ackId = uid(`outbound:ack:${kind}`);
    const msgId = `<seed-${kind}@mail.example>`;
    let newVersion: number | null = null;
    let ackText: string;
    if (kind === "applied") {
      newVersion = version + 1;
      const summary = v.applied.map(describeChange).join("; ");
      policies.push({ version: newVersion, params: J(v.newParams), effective_from: plus(t, 120), active: false, derived_from: version, change_summary: `Directive: ${summary}.`, source_email_id: inboundId, created_at: plus(t, 120) });
      audit.push({ occurred_at: plus(t, 110), actor: "DIRECTIVE", action: "DIRECTIVE_APPLIED", entity_type: "inbound_email", entity_id: inboundId, before_state: J({ policy_version: version }), after_state: J({ policy_version: newVersion, changes: v.applied }), run_id: null });
      audit.push({ occurred_at: plus(t, 120), actor: "DIRECTIVE", action: "POLICY_ACTIVATED", entity_type: "policy", entity_id: String(newVersion), before_state: J({ version }), after_state: J({ version: newVersion }), run_id: null });
      ackText = `Applied. Your instruction is now policy v${newVersion}, effective ${zonedToHm(plus(t, 120))} ET.\n\nWhat changed:\n${v.applied.map((c) => `- ${describeChange(c)}`).join("\n")}\n\nConsequence: the open PTRX position is in the Energy sector and will be closed at the next exit sweep. Future energy candidates will be rejected by the sector rule.\n\nNightwatch (paper trading simulation; no real money).`;
      policy = v.newParams;
      version = newVersion;
    } else {
      audit.push({ occurred_at: plus(t, 90), actor: "DIRECTIVE", action: "DIRECTIVE_REFUSED", entity_type: "inbound_email", entity_id: inboundId, before_state: J({ policy_version: version }), after_state: J({ refused: v.refused }), run_id: null });
      ackText = `Not applied. Nothing about the policy has changed (still v${version}).\n\n${v.refused.map((r) => `- ${r.reason}`).join("\n")}\n\nThe 10% single-position limit is a hard ceiling set by the committee's mandate; an email can lower it but never raise it above 10%. If you want a different limit inside that ceiling, reply with the number.\n\nNightwatch (paper trading simulation; no real money).`;
    }
    inbound.push({
      id: inboundId, provider_message_id: `seed-inbound-${kind}`, from_address: committee, to_address: sysAddr, subject: d.subject, body_text: d.body, body_html: null, quoted_text: null,
      message_id_header: msgId, received_at: t, signature_valid: true, sender_allowlisted: true, intent: "DIRECTIVE",
      extracted: J({ changes: d.changes, forbidden: d.forbidden, interpretation: d.interpretation, needs_clarification: false, clarifying_question: null, confirmation_token: null }),
      validation_result: J({ outcome: v.outcome, applied: v.applied, handshake: v.handshake, refused: v.refused }), action: kind === "applied" ? "APPLIED" : "REFUSED",
      confirmation_token: null, applied_policy_version: newVersion, ack_email_id: ackId, processed_at: plus(t, 75), raw: J({ simulated: true }), created_at: t,
    });
    outbound.push({
      id: ackId, type: "ACK", to_address: committee, subject: `Re: ${d.subject}`, body_html: null, body_text: ackText, in_reply_to: msgId, provider_id: `fake-${sha1(ackId).slice(0, 10)}`,
      delivery_status: "delivered", sent_at: plus(t, 130), attempts: 1, error: null, related_inbound_id: inboundId, report_date: null, created_at: plus(t, 125),
    });
  }
  const zonedToHm = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: ET, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

  // ---------------------------------------------------------------- replay
  for (const ev of events) {
    flushExits(ev.t);
    switch (ev.kind) {
      case "candidate":
        handleCandidate(ev.spec, ev.t);
        break;
      case "macro": {
        const nid = addNews(ev.item.key, 6, ev.t, ["SPY"], ev.item.headline, ev.item.body);
        addAnalysis(ev.item.key, nid, plus(ev.t, 240), { event: "MACRO_RELEASE", direction: "NEUTRAL", conf: 0.9, mag: "MODERATE", mat: 0.5, sym: "SPY", cs: false, pricedIn: false, rationale: "Scheduled macro release. Today is flagged as a macro day: index-level moves are attributed to the release rather than to single-name news. No candidate is created." });
        break;
      }
      case "decay":
        for (let i = 0; i < SOURCES.length; i++) {
          const s = i as Src;
          const before = trust.get(s)!;
          const after = decay(before, priorFor(SOURCES[i]!.tier));
          history.push({ source_id: srcId(s), trade_id: null, reward: 0, alpha_before: before.alpha, beta_before: before.beta, alpha_after: after.alpha, beta_after: after.beta, score_before: mean(before), score_after: mean(after), reason: "DAILY_DECAY", decay_date: D(ev.day), created_at: ev.t });
          trust.set(s, { ...after, obs: before.obs });
        }
        break;
      case "directive-applied":
        handleDirective("applied", ev.t);
        break;
      case "directive-refused":
        handleDirective("refused", ev.t);
        break;
      case "policy-v3": {
        const next = { ...policy, min_model_confidence: 0.6 };
        policies.push({ version: version + 1, params: J(next), effective_from: ev.t, active: false, derived_from: version, change_summary: "Operator: minimum model confidence raised from 0.55 to 0.60 after reviewing the week's aggregator-sourced losses.", source_email_id: null, created_at: ev.t });
        audit.push({ occurred_at: ev.t, actor: "OPERATOR", action: "POLICY_ACTIVATED", entity_type: "policy", entity_id: String(version + 1), before_state: J({ version, min_model_confidence: policy.min_model_confidence }), after_state: J({ version: version + 1, min_model_confidence: 0.6 }), run_id: null });
        policy = next;
        version += 1;
        break;
      }
    }
  }
  flushExits(SEED_NOW);
  policies[policies.length - 1]!.active = true;

  // ---------------------------------------------------------------- snapshots
  const snaps: Row[] = [];
  const positions: Row[] = [];
  const snapTimes: Date[] = [at(11, "16:00")];
  for (const d of [14, 15, 16, 17, 18]) {
    for (let m = 9 * 60 + 30; m <= 16 * 60; m += 15) {
      const t = at(d, `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
      if (t <= SEED_NOW) snapTimes.push(t);
    }
  }
  let prevClose = initial;
  let lastDate = "2026-12-11";
  for (const t of snapTimes) {
    const date = zonedDate(t, ET);
    if (date !== lastDate) {
      const prevSnap = snaps[snaps.length - 1];
      if (prevSnap) prevClose = prevSnap.equity as number;
      lastDate = date;
    }
    const b = book(t);
    const largest = b.pos.reduce((m, p) => Math.max(m, p.value), 0);
    snaps.push({
      taken_at: t, equity: b.equity, cash: b.cash, long_market_value: b.mv, buying_power: c2(2 * b.cash), open_positions: b.pos.length,
      deployed_pct: r4(b.mv / b.equity), largest_position_pct: r4(largest / b.equity), day_pnl_usd: c2(b.equity - prevClose), cum_pnl_usd: c2(b.equity - initial), benchmark_spy: spyAt(t, cal),
    });
    for (const p of b.pos) {
      positions.push({ taken_at: t, symbol: p.tr.symbol, qty: p.tr.qty, avg_entry: p.tr.entryFill, market_value: c2(p.value), unrealised_pnl: c2((p.price - p.tr.entryFill) * p.tr.qty), pct_of_equity: r4(p.value / b.equity), trade_id: p.tr.id });
    }
  }

  // ---------------------------------------------------------------- daily reports
  for (const d of [14, 15, 16, 17]) {
    const close = book(at(d, "16:00"));
    const openedToday = trades.filter((tr) => tr.entryDate === D(d));
    const closedToday = trades.filter((tr) => tr.exitAt && zonedDate(tr.exitAt, ET) === D(d));
    const dayPnl = closedToday.reduce((s, tr) => s + (tr.exitPrice! - tr.entryFill) * tr.qty, 0);
    const pct = ((close.equity - initial) / initial) * 100;
    const sendAt = at(d + 1, "08:45");
    const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: ET, weekday: "short" }).format(at(d, "12:00"));
    const id = uid(`outbound:report:${d}`);
    outbound.push({
      id, type: "DAILY_REPORT", to_address: e.reportRecipient, subject: `Nightwatch daily report, ${weekday} ${d} Dec: $${Math.round(close.equity).toLocaleString("en-US")} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)`,
      body_html: null,
      body_text: [
        `Portfolio value at the close: $${close.equity.toLocaleString("en-US", { minimumFractionDigits: 2 })} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}% since the start).`,
        `Opened ${openedToday.length} position${openedToday.length === 1 ? "" : "s"}: ${openedToday.map((tr) => tr.symbol).join(", ") || "none"}.`,
        `Closed ${closedToday.length}: ${closedToday.map((tr) => `${tr.symbol} (${tr.exit!.reason.toLowerCase().replace(/_/g, " ")})`).join(", ") || "none"}. Realised today: ${dayPnl >= 0 ? "+" : "-"}$${Math.abs(dayPnl).toFixed(2)}.`,
        `Open positions overnight: ${close.pos.length}. Cash: ${((close.cash / close.equity) * 100).toFixed(1)}% of the fund.`,
        "",
        "Paper trading simulation. No real money. Not investment advice.",
      ].join("\n"),
      in_reply_to: null, provider_id: `fake-${sha1(id).slice(0, 10)}`, delivery_status: "delivered", sent_at: sendAt, attempts: 1, error: null, related_inbound_id: null, report_date: D(d), created_at: plus(sendAt, -20),
    });
  }

  // ---------------------------------------------------------------- job runs + costs
  const jobs: Row[] = [];
  const costs: Row[] = [];
  const flashIn = 0.3 / 1e6;
  const flashOut = 2.5 / 1e6;
  const proIn = 1.25 / 1e6;
  const proOut = 10 / 1e6;
  const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const versionAt = (t: Date) => {
    let v = 1;
    for (const p of policies) if ((p.effective_from as Date) <= t) v = p.version as number;
    return v;
  };
  const job = (name: string, t: Date, status: string, detail: Row, items = 0, failed = 0, id?: string) => {
    if (t > SEED_NOW) return;
    const r = prng(hashString(name + iso(t)));
    const ms = 400 + Math.floor(r() * 4200);
    jobs.push({ id: id ?? uid(`job:${name}:${iso(t)}`), job: name, started_at: t, finished_at: plus(t, ms / 1000), status, items_processed: items, items_failed: failed, duration_ms: ms, error: status === "PARTIAL" ? "1 source failed: Roundup aggregator (timeout after 10s)" : null, detail: J(detail), policy_version: versionAt(t) });
  };
  for (const d of [14, 15, 16, 17, 18]) {
    const r = prng(hashString(`day-${d}`));
    // news-poll and analyse every 10 min, 08:00-16:30 ET (18:30-03:00 IST)
    for (let m = 8 * 60; m <= 16 * 60 + 30; m += 10) {
      const t = at(d, hm(m));
      const fetched = 14 + Math.floor(r() * 30);
      const dup = Math.floor(fetched * (0.15 + r() * 0.2));
      const partial = d === 16 && m === 11 * 60 + 40;
      job("news-poll", t, partial ? "PARTIAL" : "SUCCESS", { fetched, new: fetched - dup, duplicates: dup, by_source: { EDGAR: Math.floor(fetched * 0.3), Benzinga: Math.floor(fetched * 0.35), RSS: fetched - Math.floor(fetched * 0.3) - Math.floor(fetched * 0.35) } }, fetched - dup, partial ? 1 : 0);
      const ta = plus(t, 120);
      const classified = Math.max(0, Math.floor((fetched - dup) * (0.25 + r() * 0.2)));
      const tin = classified * 790 + 620;
      const tout = classified * 185;
      job("analyse", ta, "SUCCESS", { classified, model: e.gemini.modelFast, tokens_in: tin, tokens_out: tout }, classified);
      if (classified > 0 && ta <= SEED_NOW) {
        const runId = uid(`job:analyse:${iso(ta)}`);
        costs.push({ occurred_at: ta, service: "GEMINI", operation: "classify", model: e.gemini.modelFast, units: tin, unit_type: "input_tokens", unit_price_usd: flashIn, total_usd: tin * flashIn, ref_type: "job_run", ref_id: runId, run_id: runId });
        costs.push({ occurred_at: ta, service: "GEMINI", operation: "classify", model: e.gemini.modelFast, units: tout, unit_type: "output_tokens", unit_price_usd: flashOut, total_usd: tout * flashOut, ref_type: "job_run", ref_id: runId, run_id: runId });
      }
    }
    // trade-cycle (funnel)
    for (const s of CYCLE_SLOTS) {
      const t = at(d, s);
      const inCycle = candidates.filter((c) => (c.run_id as string) === uid(`job:trade-cycle:${iso(t)}`));
      const read = 70 + Math.floor(r() * 70);
      const tickers = Math.floor(read * (0.3 + r() * 0.15));
      const traded = inCycle.filter((c) => c.decision === "TRADED").length;
      const rejectedBy: Record<string, number> = {};
      for (const c of inCycle) if (c.reject_reason) rejectedBy[c.reject_reason as string] = (rejectedBy[c.reject_reason as string] ?? 0) + 1;
      const tauRow = inCycle.find((c) => c.score_breakdown && JSON.parse(c.score_breakdown as string).tau_effective !== undefined);
      job("trade-cycle", t, "SUCCESS", { funnel: { read, tickers, actionable: inCycle.length, traded }, rejected_by_reason: rejectedBy, tau_effective: tauRow ? JSON.parse(tauRow.score_breakdown as string).tau_effective : null, market: "OPEN" }, inCycle.length, 0, uid(`job:trade-cycle:${iso(t)}`));
    }
    // exit-sweep & reconcile every 15 min through the session
    for (let m = 9 * 60 + 45; m <= 16 * 60; m += 15) {
      const t = at(d, hm(m));
      const exits = trades.filter((tr) => tr.exitAt && Math.abs(tr.exitAt.getTime() - t.getTime()) < 60_000 && tr.exit && !["TAKE_PROFIT", "STOP_LOSS"].includes(tr.exit.reason)).length;
      job("exit-sweep", t, "SUCCESS", { checked: book(t).pos.length, exits }, exits);
      job("reconcile", plus(t, 300), "SUCCESS", { orphans: 0, ghosts: 0, fills_synced: trades.filter((tr) => tr.exitAt && tr.exitAt > plus(t, -600) && tr.exitAt <= plus(t, 300)).length }, 0);
    }
    job("premarket", at(d, "08:30"), "SUCCESS", { assets_refreshed: UNIVERSE.length, macro_day: d === 16 || d === 17 }, UNIVERSE.length);
    if (d > 14) job("daily-report", at(d, "08:45"), "SUCCESS", { report_date: D(d === 15 ? 14 : d - 1), recipient: "committee" }, 1);
    for (let h = 8; h <= 16; h++) job("link-check", at(d, `${String(h).padStart(2, "0")}:05`), "SUCCESS", { checked: trades.filter((tr) => tr.entryAt <= at(d, `${String(h).padStart(2, "0")}:05`)).length, broken: 0 }, 0);
    // Vercel invocations, Neon compute, Alpaca calls (free tier; metered at $0 so the ledger is complete)
    const t = at(d, "16:30");
    if (t <= SEED_NOW) {
      costs.push({ occurred_at: t, service: "VERCEL", operation: "invocations", model: null, units: 260, unit_type: "invocation", unit_price_usd: 0, total_usd: 0, ref_type: null, ref_id: null, run_id: null });
      costs.push({ occurred_at: t, service: "NEON", operation: "compute", model: null, units: 2.4, unit_type: "compute_hour", unit_price_usd: 0, total_usd: 0, ref_type: null, ref_id: null, run_id: null });
      costs.push({ occurred_at: t, service: "ALPACA", operation: "api", model: null, units: 940, unit_type: "api_call", unit_price_usd: 0, total_usd: 0, ref_type: null, ref_id: null, run_id: null });
      costs.push({ occurred_at: t, service: "SCHEDULER", operation: "triggers", model: null, units: 214, unit_type: "trigger", unit_price_usd: 0, total_usd: 0, ref_type: null, ref_id: null, run_id: null });
    }
  }
  // Frequent jobs only for the recent window (keeps the seed small): health every 5 min, inbound-poll every 10 min.
  for (let m = 8 * 60 + 40; m <= 11 * 60 + 40; m += 5) job("health", at(18, hm(m)), "SUCCESS", { db: "ok", broker: "ok", llm: "ok", mailer: "ok" });
  for (let m = 9 * 60 + 40; m <= 11 * 60 + 40; m += 10) job("inbound-poll", at(18, hm(m)), "SUCCESS", { fetched: 0, new: 0 });
  job("trade-cycle", at(14, "09:20"), "SKIPPED_MARKET_CLOSED", { market: "CLOSED", reason: "before entry window" }); // an early trigger, recorded honestly
  // Strong-model calls: directive extraction and report phrasing; email sends.
  for (const ib of inbound) {
    const t = ib.received_at as Date;
    costs.push({ occurred_at: plus(t, 30), service: "GEMINI", operation: "extract_directive", model: e.gemini.modelStrong, units: 2400, unit_type: "input_tokens", unit_price_usd: proIn, total_usd: 2400 * proIn, ref_type: "inbound_email", ref_id: ib.id, run_id: null });
    costs.push({ occurred_at: plus(t, 30), service: "GEMINI", operation: "extract_directive", model: e.gemini.modelStrong, units: 420, unit_type: "output_tokens", unit_price_usd: proOut, total_usd: 420 * proOut, ref_type: "inbound_email", ref_id: ib.id, run_id: null });
  }
  for (const ob of outbound) {
    const t = ob.sent_at as Date;
    if (ob.type === "DAILY_REPORT") {
      costs.push({ occurred_at: plus(t, -30), service: "GEMINI", operation: "phrase_report", model: e.gemini.modelStrong, units: 3100, unit_type: "input_tokens", unit_price_usd: proIn, total_usd: 3100 * proIn, ref_type: "outbound_email", ref_id: ob.id, run_id: null });
      costs.push({ occurred_at: plus(t, -30), service: "GEMINI", operation: "phrase_report", model: e.gemini.modelStrong, units: 650, unit_type: "output_tokens", unit_price_usd: proOut, total_usd: 650 * proOut, ref_type: "outbound_email", ref_id: ob.id, run_id: null });
    }
    costs.push({ occurred_at: t, service: "RESEND", operation: "send", model: null, units: 1, unit_type: "email", unit_price_usd: 0, total_usd: 0, ref_type: "outbound_email", ref_id: ob.id, run_id: null });
  }

  audit.unshift({ occurred_at: new Date("2026-12-13T00:00:00Z"), actor: "SYSTEM", action: "SEED_LOADED", entity_type: "system", entity_id: "demo-week", before_state: null, after_state: J({ note: "Simulated demo week replayed through the production decision code. Fictional companies." }), run_id: null });

  // ---------------------------------------------------------------- write
  await insertMany(q, "policies", policies.map((p) => ({ ...p, active: false })));
  await insertMany(q, "news_items", news);
  await insertMany(q, "news_items", dupNews);
  await insertMany(q, "news_analysis", analyses);
  await insertMany(q, "candidates", candidates.map((c) => ({ id: c.id, news_id: c.news_id, analysis_id: c.analysis_id, symbol: c.symbol, score: c.score ?? null, score_breakdown: c.score_breakdown ?? null, decision: c.decision, reject_reason: c.reject_reason ?? null, gate_summary: c.gate_summary ?? null, sizing: c.sizing ?? null, policy_version: c.policy_version, run_id: c.run_id, created_at: c.created_at })));
  await insertMany(q, "trades", trades.map((t) => t.row));
  await insertMany(q, "orders", orders);
  await insertMany(q, "risk_events", riskEvents);
  await insertMany(q, "source_reliability_history", history);
  await insertMany(q, "portfolio_snapshots", snaps);
  await insertMany(q, "positions_snapshot", positions);
  await insertMany(q, "inbound_emails", inbound);
  await insertMany(q, "outbound_emails", outbound);
  await insertMany(q, "job_runs", jobs);
  await insertMany(q, "cost_ledger", costs);
  await insertMany(q, "audit_log", audit);
  await q.query(`UPDATE policies SET active = true WHERE version = $1`, [version]);
  for (let i = 0; i < SOURCES.length; i++) {
    const s = trust.get(i as Src)!;
    await q.query(`UPDATE source_reliability SET alpha = $2, beta = $3, observations = $4, last_updated = $5 WHERE source_id = $1`, [srcId(i as Src), s.alpha, s.beta, s.obs, iso(at(17, "16:20"))]);
  }
  await q.query(`UPDATE sources SET last_success_at = $1, high_water_mark = $1, consecutive_failures = 0`, [iso(at(18, "11:40"))]);
  await q.query(`INSERT INTO system_state (key, value) VALUES ('data_origin', '"SEED_DEMO"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);

  log.info("seed.demo_week", { trades: trades.length, open: trades.filter((t) => !t.closed).length, candidates: candidates.length, news: news.length + dupNews.length, policies: policies.length, snapshots: snaps.length, jobs: jobs.length, final_equity: snaps[snaps.length - 1]?.equity });
}
