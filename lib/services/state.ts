/** Shared state access: active policy, system flags, calendar, audit and risk-event writers. */
import { buildNyseCalendar, type Session } from "@/lib/broker/calendar";
import type { Db, Queryable } from "@/lib/db/client";
import { now as clockNow } from "@/lib/clock";
import { currentRunId } from "@/lib/log";
import { DEFAULT_POLICY, type PolicyParams } from "@/lib/policy/schema";
import { checkInvariants } from "@/lib/policy/validator";
import { toDate } from "@/lib/time";

export interface ActivePolicy {
  version: number;
  params: PolicyParams;
  effectiveFrom: Date;
}

export async function activePolicy(q: Queryable): Promise<ActivePolicy> {
  const r = (await q.query<{ version: number; params: PolicyParams | string; effective_from: string }>(`SELECT version, params, effective_from FROM policies WHERE active ORDER BY version DESC LIMIT 1`))[0];
  if (!r) return { version: 0, params: { ...DEFAULT_POLICY }, effectiveFrom: new Date(0) };
  const params = typeof r.params === "string" ? (JSON.parse(r.params) as PolicyParams) : r.params;
  return { version: r.version, params: { ...DEFAULT_POLICY, ...params }, effectiveFrom: toDate(r.effective_from) };
}

/** Insert a new policy version and make it the only active one (INV-8: versioned, never edited). */
export async function activatePolicy(q: Queryable, p: { params: PolicyParams; derivedFrom: number | null; summary: string; sourceEmailId?: string | null; actor: "DIRECTIVE" | "OPERATOR" | "SYSTEM"; at: Date }): Promise<number> {
  const violations = checkInvariants(p.params);
  if (violations.length) throw new Error(`policy rejected at activation: ${violations.join("; ")}`);
  // §26.3: deactivate-old and activate-new commit together, so there is never zero or two active policies
  // (the partial unique index one_active_policy is the second line of defence).
  const body = async (t: Queryable): Promise<number> => {
    const next = ((await t.query<{ v: number | null }>(`SELECT max(version) AS v FROM policies`))[0]?.v ?? 0) + 1;
    await t.query(`UPDATE policies SET active = false WHERE active`);
    await t.query(`INSERT INTO policies (version, params, effective_from, active, derived_from, change_summary, source_email_id, created_at) VALUES ($1, $2, $3, true, $4, $5, $6, $3)`, [next, JSON.stringify(p.params), p.at.toISOString(), p.derivedFrom, p.summary, p.sourceEmailId ?? null]);
    await audit(t, { actor: p.actor, action: "POLICY_ACTIVATED", entityType: "policy", entityId: String(next), before: { version: p.derivedFrom }, after: { version: next, summary: p.summary } });
    return next;
  };
  const maybeDb = q as Partial<Db>;
  return typeof maybeDb.tx === "function" ? maybeDb.tx(body) : body(q);
}

export async function getState<T>(q: Queryable, key: string, fallback: T): Promise<T> {
  const r = (await q.query<{ value: T }>(`SELECT value FROM system_state WHERE key = $1`, [key]))[0];
  return r ? r.value : fallback;
}

export async function setState(q: Queryable, key: string, value: unknown): Promise<void> {
  await q.query(`INSERT INTO system_state (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [key, JSON.stringify(value), clockNow().toISOString()]);
}

export async function systemFlags(q: Queryable): Promise<{ tradingEnabled: boolean; entriesHaltedUntil: Date | null; killReason: string | null }> {
  const rows = await q.query<{ key: string; value: unknown }>(`SELECT key, value FROM system_state WHERE key IN ('trading_enabled','entries_halted_until','kill_switch_reason')`);
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const halted = m.get("entries_halted_until");
  return { tradingEnabled: m.get("trading_enabled") !== false, entriesHaltedUntil: typeof halted === "string" ? new Date(halted) : null, killReason: (m.get("kill_switch_reason") as string | null) ?? null };
}

/** Exchange calendar from market_calendar (refreshed from the broker by premarket), falling back to the compiled NYSE table. */
export async function loadCalendar(q: Queryable): Promise<Session[]> {
  const rows = await q.query<{ session_date: string; open_at: string; close_at: string; is_early_close: boolean }>(`SELECT session_date, open_at, close_at, is_early_close FROM market_calendar ORDER BY session_date`);
  if (rows.length < 10) return buildNyseCalendar("2026-11-01", "2027-06-30");
  return rows.map((r) => ({ date: r.session_date, openAt: toDate(r.open_at), closeAt: toDate(r.close_at), isEarlyClose: r.is_early_close }));
}

export async function audit(q: Queryable, a: { actor: "SYSTEM" | "DIRECTIVE" | "OPERATOR"; action: string; entityType?: string; entityId?: string; before?: unknown; after?: unknown }): Promise<void> {
  await q.query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, before_state, after_state, run_id, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
    a.actor, a.action, a.entityType ?? null, a.entityId ?? null, a.before === undefined ? null : JSON.stringify(a.before), a.after === undefined ? null : JSON.stringify(a.after), currentRunId(), clockNow().toISOString(),
  ]);
}

export async function riskEvent(q: Queryable, e: { rule: string; passed: boolean; breach?: boolean; computed: unknown; symbol?: string | null; tradeId?: string | null; candidateId?: string | null; policyVersion?: number | null }): Promise<void> {
  await q.query(`INSERT INTO risk_events (candidate_id, trade_id, symbol, rule, passed, breach, computed, policy_version, run_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
    e.candidateId ?? null, e.tradeId ?? null, e.symbol ?? null, e.rule, e.passed, e.breach ?? false, JSON.stringify(e.computed), e.policyVersion ?? null, currentRunId(), clockNow().toISOString(),
  ]);
}

export function parseJson<T>(v: unknown): T {
  return (typeof v === "string" ? JSON.parse(v) : v) as T;
}
