import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { safe, getFamily } from "@/lib/queries";
import { et, pct, pctSigned, usd } from "@/lib/format";
import { dayOfWeek, shortDate, zonedDate } from "@/lib/time";
import { Delta } from "@/components/Delta";
import { Logo } from "@/components/Icons";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Your share", robots: { index: false } };

const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export default async function FamilyPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const r = await safe((db) => getFamily(db, token));
  if (!r.ok) {
    return (
      <main className="family-shell">
        <span className="family-brand"><Logo /> NIGHTWATCH</span>
        <div className="family">
          <p className="degraded">Your figures cannot be shown right now. Nothing is wrong with your share; the page could not reach its data. Please try again shortly.</p>
        </div>
      </main>
    );
  }
  if (!r.data) notFound();
  const f = r.data;
  const [dollars, cents] = usd(f.value).replace("$", "").split(".");
  const up = f.pnl >= 0;
  return (
    <main className="family-shell">
      <span className="family-brand"><Logo /> NIGHTWATCH</span>
      <div className="family">
        <section className="card balance">
        <p className="who">{f.name}</p>
        <div className="hero-row">
          <p className="hero-num" aria-label={usd(f.value)}>
            <span className="cur">$</span>
            {dollars}
            <span className="cents">.{cents}</span>
          </p>
          <Delta x={f.pnl} text={pctSigned(f.pnlPct)} className="delta-lg" />
        </div>
        <div className="three">
          <p>
            This is what your share of the practice fund is worth today. You started with {usd(f.initial)}, so it is {up ? "up" : "down"} {usd(Math.abs(f.pnl))} ({pct(Math.abs(f.pnlPct), 2)}).
          </p>
          <p>The fund is a simulation that buys shares in US companies after important news, using pretend money; no real money is invested or at risk.</p>
          <p>It never puts more than a tenth of the fund into one company, never borrows, and sells everything it buys within three trading days.</p>
        </div>
        </section>
        <section className="card holdings" aria-labelledby="h-hold">
          <h2 id="h-hold" className="section-title" style={{ marginBottom: 12 }}>What your share holds now</h2>
          {f.holdings.length === 0 ? (
            <p className="empty">Nothing at the moment: your share is all in cash.</p>
          ) : (
            f.holdings.map((h) => (
              <div className="hold" key={h.symbol}>
                <span>
                  {h.name}
                  <small>{h.plannedExit ? `To be sold by ${WEEKDAY[dayOfWeek(h.plannedExit)]} ${shortDate(h.plannedExit).split(" ").slice(1).join(" ")} at the latest` : "Held for at most three trading days"}</small>
                </span>
                <span className="num">{usd(h.value)}</span>
              </div>
            ))
          )}
          <p className="faint" style={{ fontSize: "var(--fs-xs)", marginTop: 12 }}>
            Your share is {f.units} of {f.totalUnits} equal parts ({pct(f.share, 2)}) of the fund. {f.takenAt ? `Figures as of ${WEEKDAY[dayOfWeek(zonedDate(f.takenAt))]} ${shortDate(zonedDate(f.takenAt)).split(" ").slice(1).join(" ")}, ${et(f.takenAt)} New York time.` : ""}
          </p>
        </section>
      </div>
    </main>
  );
}
