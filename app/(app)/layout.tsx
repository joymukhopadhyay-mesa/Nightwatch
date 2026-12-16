import Link from "next/link";
import { Suspense } from "react";
import { Delta } from "@/components/Delta";
import { Logo } from "@/components/Icons";
import { NavLinks } from "@/components/NavLinks";
import { StatusPulse } from "@/components/StatusPulse";
import { degradations, env } from "@/lib/env";
import { pctSigned, usd, usdSigned } from "@/lib/format";
import { safe, getStatus, getSummary } from "@/lib/queries";

export const dynamic = "force-dynamic";

/** Operator shell: sidebar (views, and on Operations its sections), a top bar with live status and the headline figures. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const [status, summary] = await Promise.all([safe(getStatus), safe(getSummary)]);
  const st = status.ok ? status.data : null;
  const s = summary.ok ? summary.data : null;
  const notes = (() => {
    try {
      return degradations(env());
    } catch {
      return [];
    }
  })();
  const demo = notes.find((n) => n.key === "USE_FAKES");
  const other = notes.filter((n) => n.key !== "USE_FAKES");
  const day = st ? Math.max(1, Math.min(st.pilot.day, st.pilot.days)) : null;

  return (
    <div className="shell">
      <aside className="sidebar">
        <Link href="/" className="brand" aria-label="Nightwatch, overview">
          <Logo />
          <span>NIGHTWATCH</span>
        </Link>
        <Suspense fallback={<div className="side-nav" />}>
          <NavLinks />
        </Suspense>
        <div className="side-card">
          <p className="side-card-title">Paper account</p>
          <p className="side-card-text">Simulated orders only. Anchorline Capital news-driven pilot, 14–18 December 2026.</p>
          {st && day !== null && (
            <div className="pilot-days" aria-label={`Pilot day ${day} of ${st.pilot.days}`}>
              {Array.from({ length: st.pilot.days }, (_, i) => (
                <span key={i} data-state={i + 1 < day || st.pilot.finished ? "done" : i + 1 === day ? "now" : "todo"} />
              ))}
            </div>
          )}
          {st && day !== null && <p className="side-card-foot">{st.pilot.finished ? "Pilot finished" : `Day ${day} of ${st.pilot.days}`}</p>}
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <StatusPulse status={st} />
          {s && (
            <div className="kpis" aria-label="Headline figures">
              <div className="kpi">
                <span className="kpi-label">Fund</span>
                <span className="kpi-value num">{usd(s.equity)}</span>
              </div>
              <div className="kpi">
                <span className="kpi-label">
                  Today
                  <Delta x={s.dayPnl} text={pctSigned(s.dayPnl / Math.max(1, s.equity - s.dayPnl))} />
                </span>
                <span className="kpi-value num">{usdSigned(s.dayPnl)}</span>
              </div>
              <div className="kpi">
                <span className="kpi-label">
                  Since start
                  <Delta x={s.cumReturn} text={pctSigned(s.cumReturn)} />
                </span>
                <span className="kpi-value num">{usdSigned(s.equity - s.initial)}</span>
              </div>
            </div>
          )}
        </header>
        {(demo || other.length > 0) && (
          <div className="notice" role="status">
            {demo && (
              <span>
                <strong>Demo data.</strong> {demo.message}
              </span>
            )}
            {other.map((n) => (
              <span key={n.key}>{n.message}</span>
            ))}
          </div>
        )}
        <div id="main" tabIndex={-1} className="main-wrap">
          {children}
        </div>
        <footer className="footer">Anchorline Capital news-driven pilot, 14–18 December 2026. Simulated orders against a paper account only.</footer>
      </div>
    </div>
  );
}

