import Link from "next/link";
import { safe, getStatus, getSummary } from "@/lib/queries";
import { pctSigned, usd } from "@/lib/format";

export const dynamic = "force-dynamic";

/** Landing page. Must answer 200 even with an empty or unreachable database. */
export default async function Home() {
  const [status, summary] = await Promise.all([safe(getStatus), safe(getSummary)]);
  const s = summary.ok ? summary.data : null;
  const st = status.ok ? status.data : null;
  const opsHref = process.env.OPS_TOKEN && process.env.PUBLIC_OPS_LINK === "true" ? `/ops?token=${encodeURIComponent(process.env.OPS_TOKEN)}` : "/ops";
  return (
    <main>
      <div className="home">
        <h1>A paper-trading system that reads the news and explains every decision.</h1>
        <div className="explain">
          <p>It reads company filings and wire stories through the US trading day.</p>
          <p>A language model classifies each story; fixed rules decide whether to buy and how much.</p>
          <p>No position may exceed 10% of the fund, none uses borrowed money, and every one is sold within three trading days.</p>
          <p>Each trade links back to the news that caused it and the reasoning written at the time.</p>
        </div>
        <p className="status">
          {s ? (
            <>
              The simulated fund stands at <b className="num">{usd(s.equity)}</b>, {pctSigned(s.cumReturn)} since the start of the pilot
              {st ? `, day ${Math.max(1, st.pilot.day)} of ${st.pilot.days}` : ""}.
            </>
          ) : status.ok ? (
            "No portfolio data yet. The first snapshot appears after the reconcile job runs."
          ) : (
            "The database is not reachable right now, so live figures are unavailable. The pages below will show what they can."
          )}
        </p>
        <nav className="doors" aria-label="Views">
          <Link className="door" href="/summary">
            <b>Summary</b>
            <span>One screen for the investment committee: value, benchmark, limits.</span>
          </Link>
          <Link className="door" href={opsHref}>
            <b>Operations</b>
            <span>Every decision as it happens, with the reasoning, the risk checks and the arithmetic.</span>
          </Link>
          <a className="door" href="/api/health">
            <b>Health</b>
            <span>Machine-readable status for monitors.</span>
          </a>
        </nav>
      </div>
    </main>
  );
}
