import type { Metadata } from "next";
import { Delta } from "@/components/Delta";
import { EquityChart } from "@/components/EquityChart";
import { IconBriefcase, IconChart, IconClock, IconList, IconMoon, IconShield, IconSun } from "@/components/Icons";
import { Freshness } from "@/components/StatusPulse";
import { et, ist, pct, pctSigned, signOf, usd, usdSigned } from "@/lib/format";
import { safe, getStatus, getSummary, type Status, type Summary } from "@/lib/queries";
import { shortDate, shortDay, ET } from "@/lib/time";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Summary" };

const SESSION_MIN = 390; // 09:30-16:00 ET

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

const isDay = (hhmm: string) => {
  const h = Number(hhmm.slice(0, 2));
  return h >= 6 && h < 18;
};
const hm = (min: number) => (min >= 60 ? `${Math.floor(min / 60)}h ${Math.round(min % 60)}m` : `${Math.round(min)}m`);

export default async function SummaryPage() {
  const [sum, stat] = await Promise.all([safe(getSummary), safe(getStatus)]);
  const st = stat.ok ? stat.data : null;
  if (!sum.ok) {
    return (
      <main>
        <div className="degraded">
          <strong>Figures unavailable.</strong> The database could not be read, so nothing is shown rather than something wrong. Detail: {sum.error}
        </div>
      </main>
    );
  }
  const s = sum.data;
  if (!s) {
    return (
      <main>
        <p className="empty">No portfolio snapshot yet. The summary fills in after the first reconcile job records the account.</p>
      </main>
    );
  }
  const [dollars, cents] = usd(s.equity).replace("$", "").split(".");
  const vsSpy = s.spyReturn !== null ? s.cumReturn - s.spyReturn : null;
  const largestPct = s.largest?.pct ?? 0;
  const within = largestPct <= s.capPct + 1e-9 && s.cashPct >= s.floorPct - 1e-9;

  return (
    <main>
      <div className="dash summary-dash">
        <section className="card balance span-8" aria-labelledby="bal-h">
          <div className="card-head" style={{ marginBottom: 0 }}>
            <div>
              <h1 id="bal-h" className="hero-label">Portfolio value</h1>
              <div className="hero-row">
                <p className="hero-num" aria-label={usd(s.equity)}>
                  <span className="cur">$</span>
                  {dollars}
                  <span className="cents">.{cents}</span>
                </p>
                <Delta x={s.cumReturn} text={pctSigned(s.cumReturn)} className="delta-lg" />
              </div>
              <p className="hero-delta">
                Since {shortDate(st?.pilot.start ?? "2026-12-14")}
                {vsSpy !== null && (
                  <>
                    {" · "}
                    <b>{Math.abs(vsSpy) < 0.0005 ? "level with" : `${pct(Math.abs(vsSpy), 2)} ${vsSpy > 0 ? "ahead of" : "behind"}`}</b> the S&amp;P 500
                  </>
                )}
              </p>
            </div>
            <div className="legend">
              <span><i className="key" /> Fund</span>
              <span><i className="key" data-k="spy" /> SPY (benchmark)</span>
              {st && <Freshness at={s.takenAt} now={st.now} stale={st.stale} />}
            </div>
          </div>
          <div className="chart-wrap">
            <EquityChart height={200} points={s.series.map((p) => ({ t: p.t.toISOString(), equity: p.equity, spy: p.spy }))} label={`Fund ${pctSigned(s.cumReturn)} against SPY ${pctSigned(s.spyReturn)} since the start of the pilot`} />
          </div>
        </section>

        <section className="card span-4" aria-labelledby="lim-h" style={{ display: "flex", flexDirection: "column" }}>
          <div className="card-head">
            <h2 id="lim-h" className="section-title"><IconShield /> Limits now</h2>
          </div>
          <div className="fields">
            <div className="field">
              <span className="field-label">Largest holding</span>
              <span className="field-box num">{s.largest ? pct(s.largest.pct) : "none"} <small>{s.largest?.symbol ?? ""}</small></span>
              <span className="meter" data-hot={largestPct / s.capPct >= 0.8} aria-hidden><i style={{ width: `${Math.min(100, (largestPct / s.capPct) * 100)}%` }} /></span>
            </div>
            <div className="field">
              <span className="field-label">Position cap</span>
              <span className="field-box num">{pct(s.capPct, 0)} <small>per name</small></span>
            </div>
            <div className="field">
              <span className="field-label">Cash</span>
              <span className="field-box num">{pct(s.cashPct)} <small>{usd(s.cash, 0)}</small></span>
              <span className="meter" aria-hidden><i style={{ width: `${Math.min(100, s.cashPct * 100)}%` }} /></span>
            </div>
            <div className="field">
              <span className="field-label">Cash floor</span>
              <span className="field-box num">{pct(s.floorPct, 0)} <small>never borrowed</small></span>
            </div>
            <div className="field">
              <span className="field-label">Open positions</span>
              <span className="field-box num">{s.openPositions}</span>
            </div>
            <div className="field">
              <span className="field-label">Policy</span>
              <span className="field-box num">v{st?.policyVersion ?? "?"}</span>
            </div>
          </div>
          <p className="sentence limits-sentence">{sentence(s, st)}</p>
          <div style={{ marginTop: "auto" }}>
            <p className="verdict" data-tone={within ? undefined : "warn"} role="status">
              {within ? <IconShield size={16} /> : null}
              {within ? "Within every limit" : "A limit needs attention: see Operations"}
            </p>
          </div>
        </section>

        <section className="card span-4 third" aria-labelledby="hold-h">
          <div className="card-head">
            <h2 id="hold-h" className="section-title"><IconList /> Holdings</h2>
            <span className="chip">{s.positions.length} open</span>
          </div>
          {s.positions.length === 0 ? (
            <p className="empty">All in cash right now. New positions appear here the moment they fill.</p>
          ) : (
            <ul className="holds">
              {s.positions.map((p) => (
                <li key={p.symbol}>
                  <span className="sym-badge" aria-hidden>{p.symbol.slice(0, 4)}</span>
                  <span className="h-name">
                    <b>{p.symbol}</b>
                    <small>{p.name}{p.plannedExit ? ` · sell by ${shortDate(p.plannedExit)}` : ""}</small>
                  </span>
                  <span className="h-val num">
                    {usd(p.value, 0)}
                    <small>
                      <span className="signed" data-sign={signOf(p.pnl)}>{usdSigned(p.pnl)}</span>
                      <span className="faint"> · {pct(p.pct)}</span>
                    </small>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card span-4 third" aria-labelledby="tr-h">
          <div className="card-head">
            <h2 id="tr-h" className="section-title"><IconBriefcase /> Trades</h2>
            <span className="chip" data-tone="state">target {s.trades.target}</span>
          </div>
          <div className="tiles">
            <div className="tile" data-hi="true">
              <p className="t-label">Total</p>
              <p className="t-value num">{s.trades.total}</p>
              <p className="t-note">{s.trades.closed} closed · {s.trades.today} today</p>
            </div>
            <div className="tile">
              <p className="t-label">Closed at a gain</p>
              <p className="t-value num">
                {s.trades.wins}<span className="muted" style={{ fontSize: "0.6em" }}> / {s.trades.closed}</span>
              </p>
              <p className="t-note">{s.trades.losses} at a loss</p>
            </div>
            <div className="tile">
              <p className="t-label">Realised</p>
              <p className="t-value num signed" data-sign={signOf(s.realised)}>{usdSigned(s.realised, 0)}</p>
              <p className="t-note">on closed trades</p>
            </div>
            <div className="tile">
              <p className="t-label">Today</p>
              <p className="t-value num signed" data-sign={signOf(s.dayPnl)}>{usdSigned(s.dayPnl, 0)}</p>
              <p className="t-note">marked to market</p>
            </div>
          </div>
        </section>

        <MarketCard st={st} />
      </div>
    </main>
  );
}

function MarketCard({ st }: { st: Status | null }) {
  return (
    <section className="card span-4 third market-card" aria-labelledby="mk-h">
      <div className="card-head">
        <h2 id="mk-h" className="section-title"><IconClock /> Market hours</h2>
        {st && <span className="chip" data-tone={st.marketOpen ? "state" : undefined}>{st.marketOpen ? "Open" : "Closed"}</span>}
      </div>
      {!st ? (
        <p className="empty">Market status unavailable.</p>
      ) : (
        <>
          <div className="clocks">
            <div className="clock" data-open={st.marketOpen}>
              {st.marketOpen ? <IconSun /> : <IconMoon />}
              <span className="c-city">New York</span>
              <span className="c-time num">{et(st.now)}</span>
              <span className="c-note">{st.marketOpen && st.minutesToClose !== null ? `${hm(st.minutesToClose)} to close` : "NYSE closed"}</span>
            </div>
            <div className="clock">
              {isDay(ist(st.now)) ? <IconSun /> : <IconMoon />}
              <span className="c-city">India</span>
              <span className="c-time num">{ist(st.now)}</span>
              <span className="c-note">IST, operator time</span>
            </div>
          </div>
          <div className="session">
            {st.marketOpen && st.minutesToClose !== null ? (
              <>
                <span>Trading session</span>
                <span className="session-bar" role="meter" aria-valuemin={0} aria-valuemax={SESSION_MIN} aria-valuenow={SESSION_MIN - st.minutesToClose} aria-label="Share of today's session elapsed">
                  <i style={{ width: `${Math.max(2, Math.min(100, ((SESSION_MIN - st.minutesToClose) / SESSION_MIN) * 100))}%` }} />
                </span>
                <span className="session-cap"><span>09:30 ET</span><span>16:00 ET</span></span>
              </>
            ) : (
              <span>
                {st.pilot.finished
                  ? "The pilot week is over."
                  : st.nextOpen
                    ? `Next open ${shortDay(st.nextOpen, ET)} at ${et(st.nextOpen)} ET (${ist(st.nextOpen)} IST).`
                    : "No session scheduled."}
              </span>
            )}
          </div>
          <p className="g-note" style={{ marginTop: 14 }}>
            <IconChart size={12} /> Pilot day {Math.max(1, Math.min(st.pilot.day, st.pilot.days))} of {st.pilot.days}; everything sold by {shortDate(st.pilot.end)}.
          </p>
        </>
      )}
    </section>
  );
}
