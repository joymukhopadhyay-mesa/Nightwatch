import type { Metadata } from "next";
import { EquityChart } from "@/components/EquityChart";
import { Freshness } from "@/components/StatusPulse";
import { pct, pctSigned, usd, usdSigned } from "@/lib/format";
import { safe, getStatus, getSummary, type Status, type Summary } from "@/lib/queries";
import { shortDate } from "@/lib/time";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Summary" };

function sentence(s: Summary, st: Status | null): string {
  const open = s.openPositions;
  const holding = open === 0 ? "Holding no positions" : `Holding ${open} position${open === 1 ? "" : "s"}`;
  if (st && !st.tradingEnabled) return `${holding}. New buying is paused by the committee; exits continue as planned.`;
  if (st?.haltedUntil) return `${holding}. Today's loss limit was reached, so no new positions until tomorrow.`;
  if (st?.pilot.finished) return `The pilot is over: ${s.trades.total} trades, all closed within three days, every limit respected.`;
  const today = s.trades.today === 0 ? "no trades yet today" : `${s.trades.today} trade${s.trades.today === 1 ? "" : "s"} today`;
  const last = st && st.pilot.day === st.pilot.days ? " It is the last day, so it is only selling." : "";
  return `${holding}, ${today}, and every limit respected.${last}`;
}

export default async function SummaryPage() {
  const [sum, stat] = await Promise.all([safe(getSummary), safe(getStatus)]);
  const st = stat.ok ? stat.data : null;
  if (!sum.ok) {
    return (
      <main>
        <div className="degraded" style={{ marginTop: 32 }}>
          <strong>Figures unavailable.</strong> The database could not be read, so nothing is shown rather than something wrong. Detail: {sum.error}
        </div>
      </main>
    );
  }
  const s = sum.data;
  if (!s) {
    return (
      <main>
        <p className="empty" style={{ paddingTop: 48 }}>
          No portfolio snapshot yet. The summary fills in after the first reconcile job records the account.
        </p>
      </main>
    );
  }
  const [dollars, cents] = usd(s.equity).split(".");
  const vsSpy = s.spyReturn !== null ? s.cumReturn - s.spyReturn : null;
  return (
    <main>
      <section className="summary" aria-label="Portfolio summary">
        <div>
          <p className="hero-label">Portfolio value</p>
          <p className="hero-num" aria-label={usd(s.equity)}>
            {dollars}
            <span className="cents">.{cents}</span>
          </p>
          <p className="hero-delta">
            <b>{pctSigned(s.cumReturn)}</b> since {shortDate(st?.pilot.start ?? "2026-12-14")}
            {vsSpy !== null && <>; {Math.abs(vsSpy) < 0.0005 ? "level with" : `${pct(Math.abs(vsSpy), 2)} ${vsSpy > 0 ? "ahead of" : "behind"}`} the S&amp;P 500</>}
          </p>
          <p className="sentence">{sentence(s, st)}</p>
          <p className="limit-line">
            Largest holding: <b>{s.largest ? `${pct(s.largest.pct)}` : "none"}</b>
            {s.largest ? ` (${s.largest.symbol})` : ""}. Limit: <b>{pct(s.capPct, 0)}</b>.
          </p>
        </div>
        <div className="chart-wrap">
          <div className="chart-head">
            <span className="section-title">Fund against the S&amp;P 500</span>
            <span className="legend">
              <span><i className="key" /> Fund</span>
              <span><i className="key" data-k="spy" /> SPY (benchmark)</span>
              {st && <Freshness at={s.takenAt} now={st.now} stale={st.stale} />}
            </span>
          </div>
          <EquityChart points={s.series.map((p) => ({ t: p.t.toISOString(), equity: p.equity, spy: p.spy }))} label={`Fund ${pctSigned(s.cumReturn)} against SPY ${pctSigned(s.spyReturn)} since the start of the pilot`} />
        </div>
        <div className="tiles">
          <div className="tile">
            <p className="t-label">Trades</p>
            <p className="t-value">{s.trades.total}</p>
            <p className="t-note">{s.trades.closed} closed, target {s.trades.target} over the week</p>
          </div>
          <div className="tile">
            <p className="t-label">Closed at a gain</p>
            <p className="t-value">
              {s.trades.wins} of {s.trades.closed}
            </p>
            <p className="t-note">{usdSigned(s.realised)} realised</p>
          </div>
          <div className="tile">
            <p className="t-label">Cash</p>
            <p className="t-value">{pct(s.cashPct)}</p>
            <p className="t-note">never borrowed; floor {pct(s.floorPct, 0)}</p>
          </div>
          <div className="tile">
            <p className="t-label">Pilot</p>
            <p className="t-value">{st ? `Day ${Math.max(1, Math.min(st.pilot.day, st.pilot.days))} of ${st.pilot.days}` : "—"}</p>
            <p className="t-note">everything sold by {shortDate(st?.pilot.end ?? "2026-12-18")}</p>
          </div>
        </div>
      </section>
    </main>
  );
}
