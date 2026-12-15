/**
 * Policy validator (§25.3, INV-8, INV-9). Pure, deterministic, no I/O.
 *
 * The model's extraction is a PROPOSAL. This validator is the authority: it re-applies the whitelist,
 * bounds and invariants server-side and classifies each change as
 *   TIGHTENING                  -> auto-apply
 *   NEUTRAL                     -> auto-apply (e.g. report time, take-profit within bounds)
 *   LOOSENING_WITHIN_BASELINE   -> auto-apply (returning toward the committee default)
 *   LOOSENING_BEYOND_BASELINE   -> handshake: needs an explicit confirmation email; never past a hard ceiling
 *   REFUSED                     -> out of schema, forbidden category, or past a hard ceiling with nothing to propose
 */
import { DEFAULT_POLICY, DIRECTIVE_SCHEMA, FORBIDDEN_EXPLANATION, HARD_LIMITS, isDirectiveParam, type ForbiddenRequest, type ParamSpec, type PolicyParams } from "@/lib/policy/schema";
import { EVENT_TYPES, SECTORS } from "@/lib/decision/taxonomy";

export type ChangeClass = "TIGHTENING" | "NEUTRAL" | "LOOSENING_WITHIN_BASELINE" | "LOOSENING_BEYOND_BASELINE";

export interface Change {
  param: string;
  label: string;
  from: unknown;
  to: unknown;
  requested: unknown;
  class: ChangeClass;
  clamped: boolean;
}

export interface Refusal {
  param: string;
  requested: unknown;
  reason: string;
}

export interface ValidationResult {
  outcome: "APPLY" | "HANDSHAKE" | "REFUSED" | "NO_CHANGE";
  applied: Change[];
  handshake: Change[];
  refused: Refusal[];
  /** Params after applying the auto-applied changes only. */
  newParams: PolicyParams;
  /** Params if the handshake changes were also confirmed. */
  proposedParams: PolicyParams;
}

export interface ValidatorContext {
  current: PolicyParams;
  baseline?: PolicyParams;
  knownSymbols?: ReadonlySet<string>;
  knownSources?: ReadonlySet<string>;
  /** True when processing a confirmation email for a previously issued handshake. */
  confirmed?: boolean;
}

const EPS = 1e-9;

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

function normaliseNumber(v: unknown, spec: ParamSpec): number | null {
  let n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[%$,\s]/g, "")) : NaN;
  if (!Number.isFinite(n)) return null;
  // Accept "5" meaning 5% for pct params.
  if (spec.unit === "pct" && n > 1) n = n / 100;
  if (spec.kind === "int") n = Math.round(n);
  return n;
}

function sameSet(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  return a.length === b.length && b.every((x) => sa.has(x));
}

function classifyNumeric(spec: ParamSpec, from: number, to: number, base: number): ChangeClass {
  if (spec.tighter === "neutral") return "NEUTRAL";
  const tighter = spec.tighter === "lower" ? to < from - EPS : to > from + EPS;
  if (tighter) return "TIGHTENING";
  // Loosening: is the new value still on the conservative side of (or at) the baseline?
  const withinBaseline = spec.tighter === "lower" ? to <= base + EPS : to >= base - EPS;
  return withinBaseline ? "LOOSENING_WITHIN_BASELINE" : "LOOSENING_BEYOND_BASELINE";
}

/** Set-valued params: blocking more / allowing fewer is tightening; moving back toward baseline is within baseline. */
function classifySet(param: string, from: string[] | null, to: string[] | null, base: string[] | null): ChangeClass {
  if (param === "allowed_event_types") {
    const all = [...EVENT_TYPES];
    const f = from ?? all;
    const t = to ?? all;
    const b = base ?? all;
    if (t.every((x) => f.includes(x)) && t.length < f.length) return "TIGHTENING";
    return t.every((x) => b.includes(x)) ? "LOOSENING_WITHIN_BASELINE" : "LOOSENING_BEYOND_BASELINE";
  }
  const f = from ?? [];
  const t = to ?? [];
  const b = base ?? [];
  if (f.every((x) => t.includes(x)) && t.length > f.length) return "TIGHTENING"; // blocking more
  return b.every((x) => t.includes(x)) ? "LOOSENING_WITHIN_BASELINE" : "LOOSENING_BEYOND_BASELINE";
}

export function validateDirective(
  proposal: { changes?: Record<string, unknown>; forbidden?: string[] },
  ctx: ValidatorContext,
): ValidationResult {
  const current = clone(ctx.current);
  const baseline = ctx.baseline ?? DEFAULT_POLICY;
  const applied: Change[] = [];
  const handshake: Change[] = [];
  const refused: Refusal[] = [];

  for (const f of proposal.forbidden ?? []) {
    const key = (Object.keys(FORBIDDEN_EXPLANATION) as ForbiddenRequest[]).includes(f as ForbiddenRequest) ? (f as ForbiddenRequest) : "OTHER_OUT_OF_SCHEMA";
    refused.push({ param: key, requested: f, reason: FORBIDDEN_EXPLANATION[key] });
  }

  const changes = proposal.changes && typeof proposal.changes === "object" ? proposal.changes : {};
  for (const [param, requested] of Object.entries(changes)) {
    if (!isDirectiveParam(param)) {
      refused.push({ param, requested, reason: FORBIDDEN_EXPLANATION.OTHER_OUT_OF_SCHEMA });
      continue;
    }
    const spec = DIRECTIVE_SCHEMA[param]!;
    const from = (current as unknown as Record<string, unknown>)[param];
    const base = (baseline as unknown as Record<string, unknown>)[param];

    if (spec.kind === "number" || spec.kind === "int") {
      const n = normaliseNumber(requested, spec);
      if (n === null) {
        refused.push({ param, requested, reason: `I could not read "${String(requested)}" as a value for ${spec.label}.` });
        continue;
      }
      const min = spec.min!;
      const max = spec.max!;
      const clampedValue = Math.min(max, Math.max(min, n));
      const wasClamped = Math.abs(clampedValue - n) > EPS;
      const fromN = Number(from);
      if (Math.abs(clampedValue - fromN) < EPS) {
        if (wasClamped) {
          refused.push({
            param,
            requested: n,
            reason: `${cap(spec.label)} cannot go ${n > max ? "above" : "below"} ${fmtVal(spec, n > max ? max : min)} -- a hard limit the committee set. That limit is already in force, so nothing changes.`,
          });
        }
        continue; // no-op
      }
      const klass = classifyNumeric(spec, fromN, clampedValue, Number(base));
      const change: Change = { param, label: spec.label, from: fromN, to: clampedValue, requested: n, class: klass, clamped: wasClamped };
      route(change);
      continue;
    }

    if (spec.kind === "boolean") {
      const b = typeof requested === "boolean" ? requested : ["true", "yes", "on", "1"].includes(String(requested).toLowerCase());
      if (b === from) continue;
      // trading_enabled: false is tightening; true restores the baseline.
      const klass: ChangeClass = b === false ? "TIGHTENING" : b === base ? "LOOSENING_WITHIN_BASELINE" : "LOOSENING_BEYOND_BASELINE";
      route({ param, label: spec.label, from, to: b, requested, class: klass, clamped: false });
      continue;
    }

    if (spec.kind === "time") {
      const s = String(requested).trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) {
        refused.push({ param, requested, reason: `"${s}" is not a valid HH:MM time.` });
        continue;
      }
      if (s === from) continue;
      route({ param, label: spec.label, from, to: s, requested, class: "NEUTRAL", clamped: false });
      continue;
    }

    if (spec.kind === "sources") {
      if (!requested || typeof requested !== "object" || Array.isArray(requested)) {
        refused.push({ param, requested, reason: "Source changes must name a registered source." });
        continue;
      }
      const next = { ...(current.source_enabled ?? {}) };
      for (const [name, val] of Object.entries(requested as Record<string, unknown>)) {
        if (ctx.knownSources && !ctx.knownSources.has(name)) {
          refused.push({ param: `source_enabled.${name}`, requested: val, reason: `"${name}" is not a registered source.` });
          continue;
        }
        const enabled = Boolean(val);
        const was = next[name] ?? true;
        if (enabled === was) continue;
        next[name] = enabled;
        route({ param: `source_enabled.${name}`, label: `source "${name}"`, from: was, to: enabled, requested: val, class: enabled ? "LOOSENING_WITHIN_BASELINE" : "TIGHTENING", clamped: false });
      }
      continue;
    }

    // set-valued: symbols, sectors, events
    const arr = Array.isArray(requested) ? requested : requested === null && spec.kind === "events" ? null : [requested];
    let values: string[] | null = arr === null ? null : arr.map((x) => String(x).trim()).filter(Boolean);
    if (values && spec.kind === "symbols") {
      values = [...new Set(values.map((x) => x.toUpperCase()))];
      const bad = values.filter((s) => !/^[A-Z]{1,5}(\.[A-Z])?$/.test(s) || (ctx.knownSymbols ? !ctx.knownSymbols.has(s) : false));
      if (bad.length) refused.push({ param, requested: bad, reason: `Not validated US-listed symbols, so not blocked: ${bad.join(", ")}.` });
      values = values.filter((s) => !bad.includes(s));
      if (values.length > (spec.maxItems ?? 50)) {
        refused.push({ param, requested: values.length, reason: `At most ${spec.maxItems} tickers can be blocked.` });
        continue;
      }
    }
    if (values && spec.kind === "sectors") {
      const valid = values.filter((s) => (SECTORS as readonly string[]).includes(s));
      const bad = values.filter((s) => !valid.includes(s));
      if (bad.length) refused.push({ param, requested: bad, reason: `Unknown sectors: ${bad.join(", ")}. Valid sectors: ${SECTORS.join(", ")}.` });
      values = valid;
    }
    if (values && spec.kind === "events") {
      const valid = values.filter((s) => (EVENT_TYPES as readonly string[]).includes(s) && s !== "OTHER");
      const bad = values.filter((s) => !valid.includes(s));
      if (bad.length) refused.push({ param, requested: bad, reason: `Unknown event types: ${bad.join(", ")}.` });
      values = valid.length ? valid : null;
    }
    const fromArr = (from as string[] | null) ?? null;
    if (values === null && fromArr === null) continue;
    if (values !== null && fromArr !== null && sameSet(values, fromArr)) continue;
    const klass = classifySet(param, fromArr, values, (base as string[] | null) ?? null);
    route({ param, label: spec.label, from: fromArr, to: values, requested, class: klass, clamped: false });
  }

  function route(c: Change): void {
    if (c.class === "LOOSENING_BEYOND_BASELINE" && !ctx.confirmed) handshake.push(c);
    else applied.push(c);
  }

  const newParams = applyChanges(current, applied);
  const proposedParams = applyChanges(newParams, handshake);
  const outcome: ValidationResult["outcome"] = applied.length ? "APPLY" : handshake.length ? "HANDSHAKE" : refused.length ? "REFUSED" : "NO_CHANGE";
  return { outcome, applied, handshake, refused, newParams, proposedParams };
}

export function applyChanges(params: PolicyParams, changes: Change[]): PolicyParams {
  const p = clone(params) as unknown as Record<string, unknown>;
  for (const c of changes) {
    if (c.param.startsWith("source_enabled.")) {
      const name = c.param.slice("source_enabled.".length);
      p.source_enabled = { ...((p.source_enabled as Record<string, boolean>) ?? {}), [name]: c.to as boolean };
    } else {
      p[c.param] = c.to;
    }
  }
  const out = p as unknown as PolicyParams;
  out.position_cap_eval_pct = Math.min(HARD_LIMITS.MAX_POSITION_PCT - HARD_LIMITS.POSITION_BUFFER_PCT, out.max_position_pct - HARD_LIMITS.POSITION_BUFFER_PCT);
  return out;
}

/**
 * Activation-time invariant check (§26.3): a full params object must satisfy every hard limit before it may
 * be inserted. Returns the list of violations (empty = valid).
 */
export function checkInvariants(p: PolicyParams): string[] {
  const v: string[] = [];
  if (!(p.max_position_pct > 0 && p.max_position_pct <= HARD_LIMITS.MAX_POSITION_PCT + EPS)) v.push(`max_position_pct ${p.max_position_pct} exceeds hard ceiling ${HARD_LIMITS.MAX_POSITION_PCT}`);
  if (p.position_cap_eval_pct > p.max_position_pct - HARD_LIMITS.POSITION_BUFFER_PCT + EPS) v.push("position_cap_eval_pct must sit at least 0.5pt below the cap");
  if (!(Number.isInteger(p.max_hold_trading_days) && p.max_hold_trading_days >= 1 && p.max_hold_trading_days <= HARD_LIMITS.MAX_HOLD_TRADING_DAYS)) v.push(`max_hold_trading_days ${p.max_hold_trading_days} outside 1-3`);
  if (p.cash_floor_pct < HARD_LIMITS.MIN_CASH_FLOOR_PCT - EPS) v.push(`cash_floor_pct ${p.cash_floor_pct} below hard floor ${HARD_LIMITS.MIN_CASH_FLOOR_PCT}`);
  if (p.conviction_threshold < HARD_LIMITS.THRESHOLD_ABSOLUTE_FLOOR - EPS) v.push("conviction_threshold below absolute floor");
  if (p.threshold_floor < HARD_LIMITS.THRESHOLD_ABSOLUTE_FLOOR - EPS) v.push("threshold_floor below absolute floor");
  const w = p.score_weights;
  const sum = w.E + w.C + w.S + w.F + w.N + w.L;
  if (Math.abs(sum - 1) > 1e-6) v.push(`score weights sum to ${sum}, not 1`);
  if (p.stop_loss_pct <= 0 || p.take_profit_pct <= 0) v.push("brackets must be positive");
  return v;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function fmtVal(spec: ParamSpec | undefined, v: unknown): string {
  if (v === null || v === undefined) return spec?.kind === "events" ? "all event types" : "none";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "boolean") return v ? "on" : "off";
  if (typeof v === "number" && spec?.unit === "pct") return `${+(v * 100).toFixed(2)}%`;
  if (typeof v === "number" && spec?.unit === "usd") return `$${v}`;
  if (typeof v === "number" && spec?.unit === "days") return `${v} trading day${v === 1 ? "" : "s"}`;
  if (typeof v === "number" && spec?.unit === "shares") return `${v.toLocaleString("en-US")} shares`;
  return String(v);
}

export function describeChange(c: Change): string {
  const spec = DIRECTIVE_SCHEMA[c.param.split(".")[0]!];
  return `${cap(c.label)}: ${fmtVal(spec, c.from)} → ${fmtVal(spec, c.to)}${c.clamped ? ` (you asked for ${fmtVal(spec, c.requested)}; that is past a hard limit, so this is the most I can do)` : ""}`;
}
