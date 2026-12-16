import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { DecisionStream } from "@/components/DecisionStream";
import { LiveRefresh } from "@/components/LiveRefresh";
import { ComplianceProof, CostPanel, DirectiveLog, Gauges, JobsPanel, RejectionPanel, TrustPanel } from "@/components/OpsPanels";
import { PanelBoundary } from "@/components/PanelBoundary";
import { TradeStoryRow } from "@/components/TradeStory";
import { env } from "@/lib/env";
import { pct, pctSigned, signOf, usd, usdSigned } from "@/lib/format";
import { safe, getAlerts, getCompliance, getCosts, getDirectives, getJobs, getRejections, getRisk, getStatus, getStream, getSummary, getTradeStories, getTrust, type StreamKind } from "@/lib/queries";
import { timingSafeEqual } from "node:crypto";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Operations" };

type SP = Promise<{ token?: string; show?: string }>;

function tokenOk(given: string | undefined): boolean {
  const e = env();
  const want = e.opsToken || e.adminToken;
  if (!want) return e.useFakes; // open only in the zero-credential demo; a live deployment must set OPS_TOKEN
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

const FILTERS: { key: string; label: string; kinds: StreamKind[] | null }[] = [
  { key: "overview", label: "Overview", kinds: ["cycle", "traded", "rejected", "exited", "directive", "policy", "risk"] },
  { key: "all", label: "Everything", kinds: null },
  { key: "decisions", label: "Decisions", kinds: ["traded", "rejected", "exited", "directive", "policy", "risk"] },
  { key: "trades", label: "Trades and exits", kinds: ["traded", "exited"] },
  { key: "cycles", label: "Cycles", kinds: ["cycle"] },
  { key: "news", label: "Classified news", kinds: ["classified"] },
];

export default async function OpsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  if (!tokenOk(sp.token)) {
    return (
      <main>
        <div className="home">
          <section className="card home-hero" style={{ gridTemplateColumns: "1fr" }}>
            <div>
              <p className="eyebrow">Operator access</p>
              <h1>This view needs the operator link.</h1>
              <p className="explain">The operations view is opened with a link that carries an access token. Ask the pilot operator for it, or use the summary view.</p>
              <div className="home-actions">
                <Link className="btn btn-primary" href="/summary">Go to the summary</Link>
              </div>
            </div>
          </section>
        </div>
      </main>
    );
  }
  const q = (extra: Record<string, string>) => {
    const p = new URLSearchParams();
    if (sp.token) p.set("token", sp.token);
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return `/ops?${p.toString()}`;
  };
  const status = await safe(getStatus);
  const st = status.ok ? status.data : null;
  const filter = FILTERS.find((f) => f.key === sp.show) ?? FILTERS[0]!;

  return (
    <main>
      <LiveRefresh active={!!st?.marketOpen} />
      <PanelBoundary name="Status">
        <Suspense fallback={<div className="skeleton" style={{ height: 92, borderRadius: 20 }} />}>
          <StatusStrip />
        </Suspense>
      </PanelBoundary>
      <PanelBoundary name="Alerts">
        <Suspense fallback={null}>
          <Alerts />
        </Suspense>
      </PanelBoundary>
      <div className="ops-grid">
        <section className="panel" aria-labelledby="stream-h" id="stream">
          <header className="stream-head">
            <div>
              <h2 id="stream-h" className="section-title">What the system is doing</h2>
              <p className="section-sub">Newest first. Times in IST, with US Eastern beneath. Open any line for the reasoning; trades open into their full story.</p>
            </div>
            <nav className="filters" aria-label="Filter the stream">
              {FILTERS.map((f) => (
                <Link key={f.key} href={q({ show: f.key })} aria-current={f.key === filter.key ? "true" : undefined} scroll={false}>
                  {f.label}
                </Link>
              ))}
            </nav>
          </header>
          <PanelBoundary name="The decision stream">
            <Suspense fallback={<StreamSkeleton />}>
              <Stream kinds={filter.kinds} />
            </Suspense>
          </PanelBoundary>
        </section>

        <aside className="ops-side" aria-label="Limits, learning and instructions">
          <Panel id="risk" title="Risk limits now" sub="How close the book is to each hard limit.">
            <RiskBlock />
          </Panel>
          <Panel id="proof" title="Did it obey the committee?" sub="Every trade around the latest applied instruction, with the rules in force on each.">
            <ComplianceBlock />
          </Panel>
          <Panel id="trust" title="Which sources it trusts" sub="Learned from how each source's trades turned out.">
            <TrustBlock />
          </Panel>
          <Panel id="cost" title="Running cost per day">
            <CostBlock />
          </Panel>
          <Panel id="mail" title="Instructions received" sub="Every email to the system, including the ones it refused or ignored.">
            <DirectiveBlock />
          </Panel>
          <Panel id="jobs" title="Scheduled jobs" sub="Last run of each.">
            <JobsBlock />
          </Panel>
        </aside>
      </div>

      <div className="ops-wide">
      <Panel id="rejected" title="Turned down, and why" sub="Every candidate the system scored or screened and did not buy. Selectivity, not inactivity.">
        <RejectBlock />
      </Panel>
      <Panel id="trades" title="Every trade" sub="Newest first. Each opens into the news, the reasoning, the score, the 17 checks, the arithmetic and the outcome.">
        <TradesBlock />
      </Panel>
      </div>
    </main>
  );
}

function Panel({ id, title, sub, children }: { id: string; title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section className="panel" aria-labelledby={`${id}-h`} id={id}>
      <header>
        <div>
          <h2 id={`${id}-h`} className="section-title">{title}</h2>
          {sub && <p className="section-sub">{sub}</p>}
        </div>
      </header>
      <PanelBoundary name={title}>
        <Suspense fallback={<div className="skeleton" style={{ height: 120 }} />}>{children}</Suspense>
      </PanelBoundary>
    </section>
  );
}

function Failed({ what, error }: { what: string; error: string }) {
  return (
    <div className="degraded" role="status">
      <strong>{what} unavailable.</strong> The database query failed; other panels are unaffected. <span className="faint">{error.slice(0, 160)}</span>
    </div>
  );
}

function StreamSkeleton() {
  return (
    <div style={{ display: "grid", gap: 10, marginTop: 8 }}>
      {Array.from({ length: 10 }, (_, i) => (
        <div key={i} className="skeleton" style={{ height: 18, width: `${60 + ((i * 37) % 35)}%` }} />
      ))}
    </div>
  );
}

async function StatusStrip() {
  const [s, st, c] = await Promise.all([safe(getSummary), safe(getStatus), safe(getCosts)]);
  if (!s.ok) return <Failed what="Portfolio status" error={s.error} />;
  if (!s.data) return <p className="empty">No portfolio snapshot yet.</p>;
  const d = s.data;
  const t = st.ok ? st.data : null;
  return (
    <div className="card ops-strip">
      <div>
        <span className="big-label">Fund value</span>
        <span className="big num">{usd(d.equity)}</span>
      </div>
      <div className="kv" data-sign={signOf(d.dayPnl)}>Today<b className="num">{usdSigned(d.dayPnl)}</b></div>
      <div className="kv" data-sign={signOf(d.cumReturn)}>Since start<b className="num">{pctSigned(d.cumReturn)}</b></div>
      <div className="kv">Cash<b className="num">{pct(d.cashPct)}</b></div>
      <div className="kv">Open<b className="num">{d.openPositions}</b></div>
      <div className="kv">Closed / target<b className="num">{d.trades.closed} / {d.trades.target}</b></div>
      <div className="kv" data-tone={t?.haltedUntil ? "hot" : undefined}>Loss breaker<b>{t?.haltedUntil ? "tripped" : "armed"}</b></div>
      <div className="kv">Policy<b>v{t?.policyVersion ?? "?"}</b></div>
      <div className="kv">Cost today<b className="num">{c.ok ? usd(c.data.today, 3) : "—"}</b></div>
    </div>
  );
}

async function Stream({ kinds }: { kinds: StreamKind[] | null }) {
  const [entries, stories, st] = await Promise.all([safe((db) => getStream(db, { limit: 400 })), safe((db) => getTradeStories(db)), safe(getStatus)]);
  if (!entries.ok) return <Failed what="The decision stream" error={entries.error} />;
  const list = (kinds ? entries.data.filter((e) => kinds.includes(e.kind)) : entries.data).slice(0, 160);
  const map = new Map((stories.ok ? stories.data : []).map((s) => [s.id, s]));
  const liveCycle = st.ok && st.data.marketOpen ? (list.find((e) => e.kind === "cycle")?.id ?? null) : null;
  return <DecisionStream entries={list} stories={map} liveCycleId={liveCycle} />;
}

async function RiskBlock() {
  const r = await safe(getRisk);
  if (!r.ok) return <Failed what="Risk limits" error={r.error} />;
  if (!r.data) return <p className="empty">No snapshot yet.</p>;
  return <Gauges r={r.data} />;
}
async function ComplianceBlock() {
  const r = await safe(getCompliance);
  if (!r.ok) return <Failed what="Compliance proof" error={r.error} />;
  return <ComplianceProof c={r.data} />;
}
async function TrustBlock() {
  const r = await safe(getTrust);
  if (!r.ok) return <Failed what="Source trust" error={r.error} />;
  return <TrustPanel rows={r.data} />;
}
async function CostBlock() {
  const r = await safe(getCosts);
  if (!r.ok) return <Failed what="Cost" error={r.error} />;
  return <CostPanel {...r.data} />;
}
async function DirectiveBlock() {
  const r = await safe(getDirectives);
  if (!r.ok) return <Failed what="Directive log" error={r.error} />;
  return <DirectiveLog rows={r.data} />;
}
async function JobsBlock() {
  const [r, st] = await Promise.all([safe(getJobs), safe(getStatus)]);
  if (!r.ok) return <Failed what="Job health" error={r.error} />;
  return <JobsPanel jobs={r.data} now={st.ok ? st.data.now : new Date()} />;
}
async function RejectBlock() {
  const r = await safe(getRejections);
  if (!r.ok) return <Failed what="Rejections" error={r.error} />;
  return (
    <>
      <p className="section-sub" style={{ marginBottom: 12 }}>
        {r.data.total} of {r.data.candidates} candidates turned down.
      </p>
      <RejectionPanel r={r.data} />
    </>
  );
}
async function TradesBlock() {
  const r = await safe((db) => getTradeStories(db));
  if (!r.ok) return <Failed what="Trade stories" error={r.error} />;
  if (r.data.length === 0) return <p className="empty">No trades yet. The first one appears here with its full reasoning the moment it fills.</p>;
  return (
    <div className="stories">
      {r.data.map((t, i) => (
        <TradeStoryRow key={t.id} t={t} open={i === 0} />
      ))}
    </div>
  );
}

const ALERT_NAME: Record<string, string> = { db: "Database", broker: "Broker", llm: "Language model", mailer: "Email", analysis: "News classification" };

async function Alerts() {
  const r = await safe(getAlerts);
  if (!r.ok || r.data.items.length === 0) return null;
  return (
    <div className="alerts" role="alert">
      <strong>Needs attention</strong>
      <ul>
        {r.data.items.map((a) => (
          <li key={a.key}>
            <b>{ALERT_NAME[a.key] ?? a.key}:</b> {a.detail}
          </li>
        ))}
      </ul>
    </div>
  );
}
