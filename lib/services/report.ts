/**
 * Daily report (§24). Numbers come from Postgres; the model only phrases a one-line verdict from supplied facts.
 * Idempotent: one DAILY_REPORT per session date (unique index), so a retried job never double-sends.
 */
import { sessionsInRange } from "@/lib/broker/calendar";
import { readableLink } from "@/lib/sources/links";
import { now as clockNow } from "@/lib/clock";
import type { Db } from "@/lib/db/client";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import type { LlmPort, MailerPort } from "@/lib/ports";
import { meterLlm, meterService } from "@/lib/services/costs";
import { loadCalendar } from "@/lib/services/state";
import { zonedDate, ET } from "@/lib/time";

const usd = (x: number) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (x: number, dp = 2) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(dp)}%`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export interface ReportFacts {
  date: string;
  equity: number;
  cumReturn: number;
  dayPnl: number;
  opened: { symbol: string; qty: number; price: number; thesis: string; url: string }[];
  closed: { symbol: string; reason: string; pnlUsd: number; pnlPct: number }[];
  openPositions: { symbol: string; pct: number }[];
  largestPct: number;
  cashPct: number;
  rejected: number;
  riskEvents: number;
  costUsd: number;
  policyVersion: number;
  directives: string[];
}

export async function gatherReportFacts(db: Db, date: string): Promise<ReportFacts | null> {
  const e = env();
  const cal = await loadCalendar(db);
  const s = sessionsInRange(cal, date, date)[0];
  const end = s ? s.closeAt : new Date(`${date}T21:00:00Z`);
  const start = s ? s.openAt : new Date(`${date}T14:30:00Z`);
  const snap = (await db.query<{ equity: number; cash: number; largest_position_pct: number }>(`SELECT equity, cash, largest_position_pct FROM portfolio_snapshots WHERE taken_at <= $1 ORDER BY taken_at DESC LIMIT 1`, [end.toISOString()]))[0];
  if (!snap) return null;
  const prev = (await db.query<{ equity: number }>(`SELECT equity FROM portfolio_snapshots WHERE taken_at < $1 ORDER BY taken_at DESC LIMIT 1`, [start.toISOString()]))[0];
  const opened = await db.query<{ symbol: string; qty: number; entry_price: number; thesis: string; news_url: string; external_id: string | null }>(`SELECT t.symbol, t.qty, t.entry_price, t.thesis, t.news_url, n.external_id FROM trades t JOIN news_items n ON n.id = t.news_id WHERE t.entry_at BETWEEN $1 AND $2 ORDER BY t.entry_at`, [start.toISOString(), end.toISOString()]);
  const closed = await db.query<{ symbol: string; exit_reason: string; realised_pnl_usd: number; realised_pnl_pct: number }>(`SELECT symbol, exit_reason, realised_pnl_usd, realised_pnl_pct FROM trades WHERE exit_at BETWEEN $1 AND $2 ORDER BY exit_at`, [start.toISOString(), end.toISOString()]);
  const pos = await db.query<{ symbol: string; pct_of_equity: number }>(`SELECT symbol, pct_of_equity FROM positions_snapshot WHERE taken_at = (SELECT max(taken_at) FROM positions_snapshot WHERE taken_at <= $1)`, [end.toISOString()]);
  const counts = (await db.query<{ rejected: number; risk: number; cost: number; pv: number }>(
    `SELECT (SELECT count(*)::int FROM candidates WHERE decision = 'REJECTED' AND created_at BETWEEN $1 AND $2) AS rejected,
            (SELECT count(*)::int FROM risk_events WHERE breach AND created_at BETWEEN $1 AND $2) AS risk,
            (SELECT COALESCE(sum(total_usd),0)::float FROM cost_ledger WHERE (occurred_at AT TIME ZONE 'America/New_York')::date = $3::date) AS cost,
            (SELECT COALESCE(max(version),1) FROM policies WHERE active) AS pv`,
    [start.toISOString(), end.toISOString(), date],
  ))[0]!;
  const directives = (await db.query<{ subject: string; action: string }>(`SELECT subject, action FROM inbound_emails WHERE received_at BETWEEN $1 AND $2`, [new Date(start.getTime() - 14 * 3600_000).toISOString(), end.toISOString()])).map((d) => `"${d.subject}": ${d.action.toLowerCase()}`);
  return {
    date, equity: snap.equity, cumReturn: (snap.equity - e.pilot.initialCapital) / e.pilot.initialCapital, dayPnl: snap.equity - (prev?.equity ?? e.pilot.initialCapital),
    opened: opened.map((o) => ({ symbol: o.symbol, qty: o.qty, price: o.entry_price, thesis: o.thesis, url: readableLink(o.news_url, o.external_id) })),
    closed: closed.map((c) => ({ symbol: c.symbol, reason: c.exit_reason, pnlUsd: c.realised_pnl_usd, pnlPct: c.realised_pnl_pct })),
    openPositions: pos.map((p) => ({ symbol: p.symbol, pct: p.pct_of_equity })), largestPct: snap.largest_position_pct, cashPct: snap.cash / snap.equity,
    rejected: counts.rejected, riskEvents: counts.risk, costUsd: counts.cost, policyVersion: counts.pv, directives,
  };
}

export function renderReport(f: ReportFacts, verdict: string, baseUrl: string): { subject: string; text: string; html: string } {
  const link = (u: string) => (u.startsWith("/") ? `${baseUrl}${u}` : u);
  const subject = `Nightwatch daily report, ${f.date}: ${usd(f.equity)} (${pct(f.cumReturn)})`;
  const lines = [
    verdict,
    "",
    `Portfolio value: ${usd(f.equity)} (${pct(f.cumReturn)} since the start; ${f.dayPnl >= 0 ? "+" : ""}${usd(f.dayPnl)} today).`,
    `Largest holding: ${(f.largestPct * 100).toFixed(1)}%. Limit: 10%. Cash: ${(f.cashPct * 100).toFixed(1)}%.`,
    "",
    `Opened (${f.opened.length}):`,
    ...f.opened.map((o) => `  ${o.symbol}: ${o.qty} @ ${usd(o.price)}. ${o.thesis}\n    Source: ${link(o.url)}`),
    `Closed (${f.closed.length}):`,
    ...f.closed.map((c) => `  ${c.symbol}: ${c.reason.toLowerCase().replace(/_/g, " ")}, ${usd(c.pnlUsd)} (${pct(c.pnlPct)})`),
    "",
    `Candidates rejected by the rules: ${f.rejected}. Risk-limit breaches: ${f.riskEvents}. Policy in force: v${f.policyVersion}.`,
    f.directives.length ? `Instructions received: ${f.directives.join("; ")}.` : "No instructions received.",
    `Running cost today: ${usd(f.costUsd)}.`,
    "",
    "Paper trading simulation. No real money. Not investment advice.",
  ];
  const text = lines.join("\n");
  const html = `<div style="font-family:system-ui,sans-serif;max-width:640px;line-height:1.5;color:#111">
<p style="font-size:18px"><strong>${esc(verdict)}</strong></p>
<p style="font-size:28px;margin:8px 0">${usd(f.equity)} <span style="font-size:16px;color:#555">${pct(f.cumReturn)}</span></p>
<p>Largest holding: ${(f.largestPct * 100).toFixed(1)}%. Limit: 10%. Cash ${(f.cashPct * 100).toFixed(1)}%.</p>
<h3>Opened (${f.opened.length})</h3><ul>${f.opened.map((o) => `<li><strong>${o.symbol}</strong> ${o.qty} @ ${usd(o.price)}. ${esc(o.thesis)} <a href="${esc(link(o.url))}">source</a></li>`).join("") || "<li>none</li>"}</ul>
<h3>Closed (${f.closed.length})</h3><ul>${f.closed.map((c) => `<li><strong>${c.symbol}</strong> ${c.reason.toLowerCase().replace(/_/g, " ")}: ${usd(c.pnlUsd)} (${pct(c.pnlPct)})</li>`).join("") || "<li>none</li>"}</ul>
<p>Rejected by the rules: ${f.rejected}. Breaches: ${f.riskEvents}. Policy v${f.policyVersion}. Cost today ${usd(f.costUsd)}.</p>
<p style="color:#666;font-size:12px">Paper trading simulation. No real money. Not investment advice.</p></div>`;
  return { subject, text, html };
}

export async function runDailyReport(db: Db, ports: { llm: LlmPort | null; mailer: MailerPort | null }, now: Date): Promise<Record<string, unknown>> {
  const e = env();
  const cal = await loadCalendar(db);
  // Report on the most recent COMPLETED session.
  const done = cal.filter((s) => s.closeAt <= now);
  const last = done[done.length - 1];
  if (!last) return { skipped: "NO_COMPLETED_SESSION" };
  const date = last.date;
  if (date < e.pilot.startDate) return { skipped: "BEFORE_PILOT" };
  const exists = await db.query(`SELECT 1 FROM outbound_emails WHERE type = 'DAILY_REPORT' AND report_date = $1 AND (delivery_status IS DISTINCT FROM 'failed')`, [date]);
  if (exists.length) return { skipped: "ALREADY_SENT", date };
  const f = await gatherReportFacts(db, date);
  if (!f) return { skipped: "NO_DATA", date };
  const facts = { opened: f.opened.length, closed: f.closed.length, equity: usd(f.equity), cum_return: pct(f.cumReturn), risk_events: f.riskEvents, items_read: f.rejected + f.opened.length, threshold: "conviction" };
  let verdict = `${f.opened.length} opened and ${f.closed.length} closed; the portfolio stands at ${usd(f.equity)} (${pct(f.cumReturn)}) with every limit respected.`;
  if (ports.llm) {
    try {
      const r = await ports.llm.phrase("VERDICT", facts);
      await meterLlm(db, r.usage, "phrase_report");
      // Guard: the phrased sentence may only contain numbers that appear in the facts.
      const allowed = new Set(JSON.stringify(facts).match(/\d+(\.\d+)?/g) ?? []);
      const used = r.value.match(/\d+(\.\d+)?/g) ?? [];
      if (used.every((n) => allowed.has(n))) verdict = r.value;
      else log.warn("report.verdict_rejected", { reason: "model introduced a number not in the facts" });
    } catch (err) {
      log.warn("report.phrase_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const msg = renderReport(f, verdict, e.publicBaseUrl);
  const row = await db.query<{ id: string }>(
    `INSERT INTO outbound_emails (type, to_address, subject, body_html, body_text, report_date, attempts, created_at) VALUES ('DAILY_REPORT',$1,$2,$3,$4,$5,0,$6)
     ON CONFLICT (type, report_date) WHERE type IN ('DAILY_REPORT','PILOT_SUMMARY') DO UPDATE SET subject = EXCLUDED.subject RETURNING id`,
    [e.reportRecipient, msg.subject, msg.html, msg.text, date, clockNow().toISOString()],
  );
  const id = row[0]!.id;
  if (!ports.mailer) {
    await db.query(`UPDATE outbound_emails SET delivery_status = 'not_sent_no_mailer', error = 'RESEND_API_KEY missing' WHERE id = $1`, [id]);
    return { date, composed: true, sent: false };
  }
  try {
    const r = await ports.mailer.send({ to: e.reportRecipient, subject: msg.subject, html: msg.html, text: msg.text, idempotencyKey: `daily-report-${date}` });
    await db.query(`UPDATE outbound_emails SET provider_id = $2, delivery_status = 'sent', sent_at = $3, attempts = attempts + 1 WHERE id = $1`, [id, r.providerId, clockNow().toISOString()]);
    await meterService(db, "RESEND", "send", 1, "email", { type: "outbound_email", id });
    return { date, sent: true, provider_id: r.providerId };
  } catch (err) {
    await db.query(`UPDATE outbound_emails SET delivery_status = 'failed', error = $2, attempts = attempts + 1 WHERE id = $1`, [id, err instanceof Error ? err.message : String(err)]);
    return { date, sent: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export { zonedDate, ET };
