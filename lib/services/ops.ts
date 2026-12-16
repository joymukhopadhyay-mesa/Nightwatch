/** Premarket refresh, daily trust decay, health, link check, kill switch. */
import { now as clockNow } from "@/lib/clock";
import { BLOCKED_STATUSES, isListingUrl } from "@/lib/sources/links";
import type { Db } from "@/lib/db/client";
import { degradations, env } from "@/lib/env";
import { log } from "@/lib/log";
import type { BrokerPort } from "@/lib/ports";
import { looksLeveragedOrInverse } from "@/lib/risk/gate";
import { isMacroDay } from "@/lib/sources/macro";
import { audit, setState } from "@/lib/services/state";
import { decay, mean, priorFor } from "@/lib/trust/beta";
import { addCalendarDays, zonedDate, ET } from "@/lib/time";

/** Daily forgetting toward the tier prior (§17.3), once per source per date (unique index makes replay a no-op). */
export async function runDailyDecay(db: Db, date: string): Promise<number> {
  const rows = await db.query<{ source_id: number; alpha: number; beta: number; tier: string }>(`SELECT r.source_id, r.alpha, r.beta, s.tier FROM source_reliability r JOIN sources s ON s.id = r.source_id`);
  let n = 0;
  for (const r of rows) {
    const after = decay(r, priorFor(r.tier));
    const ins = await db.query(
      `INSERT INTO source_reliability_history (source_id, trade_id, reward, alpha_before, beta_before, alpha_after, beta_after, score_before, score_after, reason, decay_date, created_at)
       VALUES ($1, NULL, 0, $2, $3, $4, $5, $6, $7, 'DAILY_DECAY', $8, $9) ON CONFLICT DO NOTHING RETURNING id`,
      [r.source_id, r.alpha, r.beta, after.alpha, after.beta, mean(r), mean(after), date, clockNow().toISOString()],
    );
    if (!ins.length) continue;
    await db.query(`UPDATE source_reliability SET alpha = $2, beta = $3, last_updated = $4 WHERE source_id = $1`, [r.source_id, after.alpha, after.beta, clockNow().toISOString()]);
    n++;
  }
  return n;
}

export async function runPremarket(db: Db, broker: BrokerPort | null, now: Date): Promise<Record<string, unknown>> {
  const today = zonedDate(now, ET);
  const out: Record<string, unknown> = { date: today, macro_day: isMacroDay(today) };
  await setState(db, "macro_day", { date: today, value: isMacroDay(today) });
  // Decay for the previous calendar day (idempotent per date)
  out.decayed_sources = await runDailyDecay(db, addCalendarDays(today, -1));
  // A new session clears any session-scoped entry halt
  await setState(db, "entries_halted_until", null);
  if (!broker) return { ...out, broker: "unavailable" };
  // Calendar from the broker is authoritative
  try {
    const cal = await broker.getCalendar(addCalendarDays(today, -10), addCalendarDays(today, 40));
    for (const s of cal) {
      await db.query(`INSERT INTO market_calendar (session_date, open_at, close_at, is_early_close) VALUES ($1,$2,$3,$4) ON CONFLICT (session_date) DO UPDATE SET open_at = EXCLUDED.open_at, close_at = EXCLUDED.close_at, is_early_close = EXCLUDED.is_early_close`, [s.date, s.openAt.toISOString(), s.closeAt.toISOString(), s.isEarlyClose]);
    }
    out.calendar_sessions = cal.length;
  } catch (e) {
    out.calendar_error = e instanceof Error ? e.message : String(e);
  }
  // Refresh liquidity/price metadata for symbols seen recently or held
  const syms = (await db.query<{ symbol: string }>(
    `SELECT DISTINCT unnest(symbols) AS symbol FROM news_items WHERE published_at > $1 UNION SELECT symbol FROM trades WHERE status IN ('PENDING','OPEN','CLOSING') UNION SELECT symbol FROM assets WHERE updated_at < $1 LIMIT 300`,
    [new Date(now.getTime() - 3 * 86_400_000).toISOString()],
  )).map((r) => r.symbol);
  let refreshed = 0;
  for (const sym of syms) {
    try {
      const [a, vol, q] = await Promise.all([broker.getAsset(sym), broker.getAvgDailyVolume(sym, 20), broker.getLatestQuote(sym)]);
      if (!a) continue;
      await db.query(
        `INSERT INTO assets (symbol, name, exchange, tradable, leveraged_or_inverse, avg_volume_20d, last_price, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (symbol) DO UPDATE SET name = EXCLUDED.name, exchange = EXCLUDED.exchange, tradable = EXCLUDED.tradable, avg_volume_20d = COALESCE(EXCLUDED.avg_volume_20d, assets.avg_volume_20d), last_price = COALESCE(EXCLUDED.last_price, assets.last_price), updated_at = EXCLUDED.updated_at`,
        [a.symbol, a.name, a.exchange, a.tradable && a.status === "active", looksLeveragedOrInverse(a.name), vol, q?.last ?? null, now.toISOString()],
      );
      refreshed++;
    } catch (e) {
      log.warn("premarket.asset_failed", { symbol: sym, error: e instanceof Error ? e.message : String(e) });
    }
  }
  out.assets_refreshed = refreshed;
  return out;
}

export interface HealthReport {
  status: "ok" | "degraded" | "down";
  checks: Record<string, { ok: boolean; detail: string }>;
  degraded: string[];
  at: string;
}

/** Called by the health JOB (may call the broker). The public /api/health route reads only Postgres. */
export async function runHealth(db: Db, broker: BrokerPort | null): Promise<HealthReport> {
  const e = env();
  const checks: HealthReport["checks"] = {};
  try {
    await db.query("SELECT 1");
    checks.db = { ok: true, detail: e.modes.db };
  } catch (err) {
    checks.db = { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
  if (broker) {
    try {
      const c = await broker.getClock();
      checks.broker = { ok: true, detail: `${broker.mode}; market ${c.isOpen ? "open" : "closed"}` };
    } catch (err) {
      checks.broker = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  } else checks.broker = { ok: false, detail: "not configured" };
  checks.llm = { ok: e.modes.llm !== "unavailable", detail: e.modes.llm };
  // A bad model key shows up as a growing analysis backlog, not as a configuration error (§33.5).
  const backlog = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM news_items WHERE status = 'NEW' AND ingested_at < $1`, [new Date(clockNow().getTime() - 30 * 60_000).toISOString()]))[0]?.n ?? 0;
  checks.analysis = backlog > 0 ? { ok: false, detail: `${backlog} news item${backlog === 1 ? "" : "s"} waiting more than 30 minutes for classification; check the model key` } : { ok: true, detail: "no backlog" };
  checks.mailer = { ok: e.modes.mailer !== "unavailable", detail: e.modes.mailer };
  const stale = await db.query<{ job: string; last: string }>(`SELECT job, max(started_at) AS last FROM job_runs GROUP BY job`);
  checks.scheduler = { ok: stale.length > 0, detail: stale.length ? `${stale.length} jobs have run` : "no job has run yet -- is the external scheduler configured?" };
  const failing = Object.values(checks).filter((c) => !c.ok).length;
  return { status: !checks.db!.ok ? "down" : failing ? "degraded" : "ok", checks, degraded: degradations(e).map((d) => d.key), at: clockNow().toISOString() };
}

/**
 * FR-1302: every trade's news link must be readable. Three outcomes are kept apart:
 *  - broken: the page is gone or errors (404/410/5xx, timeout). This is the only one that makes the run PARTIAL.
 *  - blocked: the publisher refused our declared bot (401/403/429). We do not disguise the checker, so the page is unverified, not missing.
 *  - listing: the feed gave a section/search page, not the article. The trade links to our own evidence page instead, which always opens.
 */
export type LinkCheckResult = {
  checked: number;
  broken: { trade: string; url: string; status: string }[];
  blocked: { trade: string; url: string; status: string }[];
  listing: { trade: string; url: string }[];
};
export async function runLinkCheck(db: Db): Promise<LinkCheckResult> {
  const rows = await db.query<{ id: string; news_url: string; symbol: string }>(`SELECT id, news_url, symbol FROM trades WHERE created_at > $1 ORDER BY created_at DESC LIMIT 60`, [new Date(clockNow().getTime() - 10 * 86_400_000).toISOString()]);
  const out: LinkCheckResult = { checked: rows.length, broken: [], blocked: [], listing: [] };
  const ua = { "User-Agent": env().edgarUserAgent };
  for (const r of rows) {
    if (!/^https?:\/\//.test(r.news_url)) continue;
    if (isListingUrl(r.news_url)) {
      out.listing.push({ trade: r.id, url: r.news_url });
      continue;
    }
    try {
      let res = await fetch(r.news_url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(8000), headers: ua });
      if (res.status === 405 || res.status === 403) res = await fetch(r.news_url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(8000), headers: ua });
      if (BLOCKED_STATUSES.has(res.status)) out.blocked.push({ trade: r.id, url: r.news_url, status: String(res.status) });
      else if (res.status >= 400) out.broken.push({ trade: r.id, url: r.news_url, status: String(res.status) });
    } catch (e) {
      out.broken.push({ trade: r.id, url: r.news_url, status: e instanceof Error ? e.name : "error" });
    }
  }
  return out;
}

export async function setKillSwitch(db: Db, enabled: boolean, reason: string): Promise<void> {
  await setState(db, "trading_enabled", enabled);
  await setState(db, "kill_switch_reason", enabled ? null : reason);
  await audit(db, { actor: "OPERATOR", action: enabled ? "TRADING_RESUMED" : "KILL_SWITCH_ENGAGED", entityType: "system", entityId: "trading_enabled", after: { enabled, reason } });
}
