import Link from "next/link";
import { Delta } from "@/components/Delta";
import { IconActivity, IconArrowUpRight, IconChart, IconClock, IconPulse, IconShield } from "@/components/Icons";
import { safe, getStatus, getSummary } from "@/lib/queries";
import { pctSigned, usd } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Landing page. Must answer 200 even with an empty or unreachable database. */
export default async function Home() {
  const [status, summary] = await Promise.all([safe(getStatus), safe(getSummary)]);
  const s = summary.ok ? summary.data : null;
  const st = status.ok ? status.data : null;
  const opsHref = process.env.OPS_TOKEN && process.env.PUBLIC_OPS_LINK === "true" ? `/ops?token=${encodeURIComponent(process.env.OPS_TOKEN)}` : "/ops";
  // Representative family view for reviewers: one family's own link, kept in an env var (never in the repo).
  const familyHref = process.env.PUBLIC_FAMILY_TOKEN ? `/family/${encodeURIComponent(process.env.PUBLIC_FAMILY_TOKEN)}` : null;
  const [dollars, cents] = s ? usd(s.equity).replace("$", "").split(".") : ["", ""];
  return (
    <main>
      <div className="home">
        <section className="card home-hero" aria-labelledby="home-h">
          <div>
            <p className="eyebrow">Anchorline pilot · paper trading</p>
            <h1 id="home-h">A paper-trading system that reads the news and explains every decision.</h1>
            <div className="explain">
              <p>It reads company filings and wire stories through the US trading day. A language model classifies each story; fixed rules decide whether to buy and how much.</p>
              <p>Each trade links back to the news that caused it and the reasoning written at the time.</p>
            </div>
            <div className="home-actions">
              <Link className="btn btn-primary" href="/summary">
                Open the summary <IconArrowUpRight size={16} />
              </Link>
              <Link className="btn" href={opsHref}>
                See every decision
              </Link>
            </div>
          </div>
          <div className="home-stat">
            <div>
              <p className="hero-label">Simulated fund</p>
              {s ? (
                <>
                  <div className="hero-row">
                    <p className="hero-num" aria-label={usd(s.equity)}>
                      <span className="cur">$</span>
                      {dollars}
                      <span className="cents">.{cents}</span>
                    </p>
                  </div>
                  <p className="hero-delta" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <Delta x={s.cumReturn} text={pctSigned(s.cumReturn)} className="delta-lg" /> since the start
                    {st ? `, day ${Math.max(1, st.pilot.day)} of ${st.pilot.days}` : ""}
                  </p>
                </>
              ) : (
                <p className="status">
                  {status.ok
                    ? "No portfolio data yet. The first snapshot appears after the reconcile job runs."
                    : "The database is not reachable right now, so live figures are unavailable. The views will show what they can."}
                </p>
              )}
            </div>
            <ul className="rules" aria-label="Hard rules">
              <li><IconShield size={16} /> No position above 10% of the fund</li>
              <li><IconShield size={16} /> Never uses borrowed money</li>
              <li><IconClock size={16} /> Every position sold within three trading days</li>
            </ul>
          </div>
        </section>

        <nav className={familyHref ? "doors doors-4" : "doors"} aria-label="Views">
          <Link className="card door" href="/summary">
            <span className="door-icon"><IconChart size={20} /></span>
            <span>
              <b>Summary</b>
              <span className="door-text">One screen for the investment committee: value, benchmark, limits.</span>
            </span>
            <IconArrowUpRight className="door-go" />
          </Link>
          <Link className="card door" href={opsHref}>
            <span className="door-icon"><IconActivity size={20} /></span>
            <span>
              <b>Operations</b>
              <span className="door-text">Every decision as it happens, with the reasoning, the risk checks and the arithmetic.</span>
            </span>
            <IconArrowUpRight className="door-go" />
          </Link>
          {familyHref && (
            <Link className="card door" href={familyHref}>
              <span className="door-icon"><IconShield size={20} /></span>
              <span>
                <b>Family view</b>
                <span className="door-text">One family's own share of the portfolio, in plain words. One example of the 14.</span>
              </span>
              <IconArrowUpRight className="door-go" />
            </Link>
          )}
          <a className="card door" href="/api/health" target="_blank" rel="noreferrer">
            <span className="door-icon"><IconPulse size={20} /></span>
            <span>
              <b>Health</b>
              <span className="door-text">Machine-readable status for monitors. Opens in a new tab.</span>
            </span>
            <IconArrowUpRight className="door-go" />
          </a>
        </nav>
      </div>
    </main>
  );
}
