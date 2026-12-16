import type { Metadata } from "next";
import { LiveRefresh } from "@/components/LiveRefresh";
import { ago, et, ist } from "@/lib/format";
import { getHealth } from "@/lib/services/health";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "System health" };

const PARTS: { key: string; label: string; what: string }[] = [
  { key: "broker", label: "Broker", what: "Alpaca paper account (orders and positions)" },
  { key: "llm", label: "News reader", what: "The language model that classifies each story" },
  { key: "news", label: "News feeds", what: "Filings and wire stories being collected" },
  { key: "mailer", label: "Email", what: "Daily report and instructions by email" },
  { key: "db", label: "Records", what: "The database holding every decision" },
];

const JOBS: Record<string, { label: string; what: string }> = {
  "news-poll": { label: "Collect news", what: "Fetches new filings and stories" },
  analyse: { label: "Read the news", what: "Classifies each story and drafts the reasoning" },
  premarket: { label: "Pre-market check", what: "Prepares the day before the open" },
  "trade-cycle": { label: "Trade decisions", what: "Scores stories, applies the risk limits, places orders" },
  "exit-sweep": { label: "Exit check", what: "Sells positions that hit their deadline or target" },
  reconcile: { label: "Reconcile", what: "Matches our records to the broker and updates source trust" },
  "daily-report": { label: "Daily report", what: "Sends the evening email" },
  "inbound-poll": { label: "Inbox check", what: "Reads instructions sent by email" },
  health: { label: "Self-check", what: "Looks for anything stuck or late" },
  "link-check": { label: "Link check", what: "Confirms each trade's news link still opens" },
};
const JOB_ORDER = Object.keys(JOBS);

const STATUS: Record<string, { text: string; tone: "ok" | "warn" | "bad" | "idle" }> = {
  SUCCESS: { text: "Healthy", tone: "ok" },
  PARTIAL: { text: "Partly done", tone: "warn" },
  FAILED: { text: "Failed", tone: "bad" },
  RUNNING: { text: "Running", tone: "ok" },
  SKIPPED_LOCKED: { text: "Skipped (already running)", tone: "idle" },
  SKIPPED_MARKET_CLOSED: { text: "Skipped (market closed)", tone: "idle" },
};

const when = (iso: string, now: Date) => {
  const d = new Date(iso);
  return `${ago(d, now)} · ${et(d)} ET · ${ist(d)} IST`;
};

/** Plain-language system health. Same data as /api/health; reads the database only. */
export default async function HealthPage() {
  const h = await getHealth();
  const now = new Date();

  if (h.status === "down") {
    return (
      <main>
        <div className="home">
          <section className="card home-hero" style={{ gridTemplateColumns: "1fr" }}>
            <div>
              <p className="eyebrow">System health</p>
              <h1>The records database is not reachable right now.</h1>
              <p className="explain">The trading pipeline needs its database. This page will show the status again as soon as it answers.</p>
            </div>
          </section>
        </div>
      </main>
    );
  }

  const jobs = Object.entries(h.jobs).sort(([a], [b]) => (JOB_ORDER.indexOf(a) + 1 || 99) - (JOB_ORDER.indexOf(b) + 1 || 99));
  const failed = jobs.filter(([, j]) => j.status === "FAILED");
  const partial = jobs.filter(([, j]) => j.status === "PARTIAL");
  const needsAttention = failed.length > 0 || h.degraded.length > 0;
  const trading = h.state.trading_enabled !== false;
  const halted = typeof h.state.entries_halted_until === "string" ? h.state.entries_halted_until : null;
  const headline = needsAttention ? "Something needs attention." : partial.length > 0 ? "Running, with one small caveat." : "All systems running.";

  return (
    <main>
      <LiveRefresh active />
      <div className="home health">
        <section className="card home-hero" style={{ gridTemplateColumns: "1fr" }} aria-labelledby="health-h">
          <div>
            <p className="eyebrow">System health</p>
            <h1 id="health-h" data-tone={needsAttention ? "warn" : "ok"}>{headline}</h1>
            <div className="explain">
              <p>
                Trading is <b>{trading ? "on" : "switched off"}</b>
                {halted ? `, with new entries paused until ${halted}` : ""}. Every order goes to a paper account, so no real money is involved.
              </p>
              <p>
                Last portfolio snapshot: <b>{h.last_snapshot_at ? when(h.last_snapshot_at, now) : "none yet"}</b>.
              </p>
            </div>
          </div>
        </section>

        {h.degraded.length > 0 && (
          <div className="degraded" role="status">
            {h.degraded.map((d) => (
              <p key={d.key}>
                <strong>{d.key}:</strong> {d.message}
              </p>
            ))}
          </div>
        )}

        <section className="card health-card" aria-labelledby="parts-h">
          <h2 id="parts-h" className="health-h2">Connected services</h2>
          <ul className="health-list">
            {PARTS.map((p) => {
              const mode = h.modes[p.key];
              const live = mode !== undefined && mode !== "fake" && mode !== "memory";
              return (
                <li key={p.key}>
                  <span>
                    <b>{p.label}</b>
                    <span className="health-what">{p.what}</span>
                  </span>
                  <span className="chip" data-tone={live ? "state" : "ink"}>{live ? "Live" : "Simulated"}</span>
                </li>
              );
            })}
            <li>
              <span>
                <b>Paper only</b>
                <span className="health-what">Orders can only go to the paper-trading host</span>
              </span>
              <span className="chip" data-tone="state">Yes</span>
            </li>
          </ul>
        </section>

        <section className="card health-card" aria-labelledby="jobs-h">
          <h2 id="jobs-h" className="health-h2">Scheduled jobs</h2>
          <p className="health-note">Each job runs on a timer. The time shown is its latest run.</p>
          <ul className="health-list">
            {jobs.map(([name, j]) => {
              const meta = JOBS[name] ?? { label: name, what: "" };
              const st = STATUS[j.status] ?? { text: j.status.toLowerCase().replace(/_/g, " "), tone: "idle" as const };
              return (
                <li key={name}>
                  <span>
                    <b>{meta.label}</b>
                    <span className="health-what">{meta.what}</span>
                    <span className="health-when num">{when(j.at, now)}</span>
                  </span>
                  <span className="chip" data-tone={st.tone === "ok" ? "state" : st.tone === "idle" ? undefined : "ink"}>{st.text}</span>
                </li>
              );
            })}
          </ul>
          {h.link_check && h.link_check.checked > 0 && (
            <p className="health-note">
              Link check, latest run: {h.link_check.checked} trade links looked at.{" "}
              {h.link_check.broken > 0 ? `${h.link_check.broken} could not be opened (page missing or erroring). ` : "None are broken. "}
              {h.link_check.blocked > 0 && `${h.link_check.blocked} publisher site${h.link_check.blocked === 1 ? "" : "s"} refuse automated visits, so those could not be confirmed by the checker, though they open in a normal browser. `}
              {h.link_check.listing > 0 && `${h.link_check.listing} point${h.link_check.listing === 1 ? "s" : ""} to a publisher section page, so the trade links to our stored copy of the news item instead.`}
            </p>
          )}
        </section>

        <p className="health-foot">
          Monitors and scripts can read the same status as JSON at <a href="/api/health">/api/health</a>.
        </p>
      </div>
    </main>
  );
}
