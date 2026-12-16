import type { Compliance, CostDay, DirectiveRow, JobHealth, Rejections, RiskPanel, TrustRow } from "@/lib/queries";
import { ago, day, et, ist, pct, reasonLabel, usd } from "@/lib/format";
import { shortDate } from "@/lib/time";

// ---------------------------------------------------------------- risk

export function Gauges({ r }: { r: RiskPanel }) {
  const maxScale = r.cap * 1.1;
  return (
    <>
      <div className="gauges">
        {r.gauges.map((g) => (
          <div className="gauge" key={g.key} data-hot={g.use >= 0.8}>
            <div className="g-head">
              <span>{g.label}</span>
              <span className="num">{g.text}</span>
            </div>
            <div className="g-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(g.use * 100)} aria-label={`${g.label}: ${Math.round(g.use * 100)}% of the allowance used`}>
              <span className="g-fill" style={{ width: `${Math.min(100, Math.max(g.use > 0 ? 1.5 : 0, g.use * 100))}%` }} />
            </div>
            {g.note && <p className="g-note">{g.note}</p>}
          </div>
        ))}
      </div>
      {r.perPosition.length > 0 && (
        <div className="caps" aria-label="Each position against the 10% cap">
          <p className="g-note" style={{ marginBottom: 6 }}>
            Each position against the {pct(r.cap, 0)} cap (dashed) and the {pct(r.capEval)} sizing line (solid).
          </p>
          {r.perPosition.map((p) => (
            <div className="cap-row" key={p.symbol}>
              <span>{p.symbol}</span>
              <span className="cap-bar">
                <i style={{ width: `${(p.pct / maxScale) * 100}%` }} />
                <span className="limit-eval" style={{ left: `${(r.capEval / maxScale) * 100}%` }} />
                <span className="limit" style={{ left: `${(r.cap / maxScale) * 100}%` }} />
              </span>
              <span className="num" style={{ textAlign: "right" }}>{pct(p.pct)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- compliance proof (§26.2)

export function ComplianceProof({ c }: { c: Compliance }) {
  if (!c.directive) return <p className="empty">No committee instruction has been applied yet. When one is, this shows every trade before and after it with the rules in force on each.</p>;
  const before = c.rows.filter((r) => !r.after);
  const after = c.rows.filter((r) => r.after);
  const allOk = after.every((r) => r.ok);
  return (
    <div>
      <p className="section-sub" style={{ marginBottom: 10 }}>
        &ldquo;{c.directive.subject}&rdquo;, in force from {day(c.directive.effectiveAt)} {et(c.directive.effectiveAt)} ET as policy v{c.directive.version}: {c.directive.summary.replace(/\.+$/, "")}.{" "}
        <b style={{ color: after.length === 0 || allOk ? "var(--accent)" : "var(--down)" }}>{after.length === 0 ? "No new trades since." : allOk ? `All ${after.length} later trades complied.` : "A later trade did not comply."}</b>
      </p>
      <div className="table-scroll">
      <table className="proof">
        <thead>
          <tr>
            <th>Trade</th>
            <th>Sector</th>
            <th className="r">Size</th>
            <th className="r">Cap</th>
            <th className="r">Cash floor</th>
            <th className="r">Policy</th>
          </tr>
        </thead>
        <tbody>
          {before.slice(-3).map((r) => <Row key={`${r.symbol}-${r.entryAt.toISOString()}`} r={r} />)}
          <tr className="divider">
            <td colSpan={6}>Instruction takes effect, {et(c.directive.effectiveAt)} ET</td>
          </tr>
          {after.slice(0, 8).map((r) => <Row key={`${r.symbol}-${r.entryAt.toISOString()}`} r={r} />)}
          {after.length > 8 && (
            <tr>
              <td colSpan={6} className="faint">
                and {after.length - 8} more, {after.slice(8).every((r) => r.ok) ? "all within the rules in force" : "see the trade list"}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </div>
      {c.exitsForced.length > 0 && (
        <p className="g-note" style={{ marginTop: 8 }}>
          Held positions that the instruction ruled out were sold: {c.exitsForced.map((x) => `${x.symbol} at ${et(x.at)} ET`).join(", ")}.
        </p>
      )}
    </div>
  );
}

function Row({ r }: { r: Compliance["rows"][number] }) {
  return (
    <tr data-after={r.after}>
      <td>
        <b>{r.symbol}</b> <span className="faint">{day(r.entryAt)} {et(r.entryAt)}</span>
      </td>
      <td>{r.sector}{r.blockedSectors.includes(r.sector ?? "") ? " (blocked)" : ""}</td>
      <td className="r num">{pct(r.pct, 2)}</td>
      <td className="r num">{pct(r.capInForce, 0)}</td>
      <td className="r num">{pct(r.floorInForce, 0)}</td>
      <td className="r num">v{r.version}</td>
    </tr>
  );
}

// ---------------------------------------------------------------- trust

export function TrustPanel({ rows }: { rows: TrustRow[] }) {
  return (
    <div className="trust">
      {rows.map((r) => (
        <div className="trust-row" key={r.id}>
          <span className="t-name">
            {r.name}
            <small>
              {r.suspended ? "suspended" : `${r.n} closed trade${r.n === 1 ? "" : "s"}`}, started at {r.prior.toFixed(2)}
            </small>
          </span>
          <Spark h={r.history} prior={r.prior} />
          <span className="t-val num">
            {r.mean.toFixed(2)}
            <small>± {r.sd.toFixed(2)}</small>
          </span>
        </div>
      ))}
      <p className="g-note">Trust is a running average of how each source&apos;s trades turned out. The shaded band is ± one standard deviation; it narrows as evidence builds. Dashed: starting belief.</p>
    </div>
  );
}

function Spark({ h, prior }: { h: { t: Date; mean: number; sd: number }[]; prior: number }) {
  const W = 120, H = 34, P = 3;
  const n = Math.max(1, h.length - 1);
  const x = (i: number) => P + (i / n) * (W - 2 * P);
  // Local scale (band and prior included) so a week's movement is visible; the number beside it carries the level.
  const lo = Math.max(0, Math.min(prior, ...h.map((p) => p.mean - p.sd)) - 0.02);
  const hi = Math.min(1, Math.max(prior, ...h.map((p) => p.mean + p.sd)) + 0.02);
  const y = (v: number) => P + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / Math.max(0.05, hi - lo)) * (H - 2 * P);
  const line = h.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.mean).toFixed(1)}`).join("");
  const band = `${h.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.mean + p.sd).toFixed(1)}`).join("")}${[...h].reverse().map((p, j) => `L${x(h.length - 1 - j).toFixed(1)},${y(p.mean - p.sd).toFixed(1)}`).join("")}Z`;
  const last = h.at(-1)!;
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={`Trust moved from ${prior.toFixed(2)} to ${last.mean.toFixed(2)}`}>
      <path className="band" d={band} />
      <line className="prior" x1={P} x2={W - P} y1={y(prior)} y2={y(prior)} />
      <path className="line" d={line} />
      <circle className="dot" cx={x(h.length - 1)} cy={y(last.mean)} r={2.8} />
    </svg>
  );
}

// ---------------------------------------------------------------- cost

export function CostPanel({ days, total, perTrade, budgetDaily }: { days: CostDay[]; total: number; perTrade: number | null; budgetDaily: number }) {
  if (days.length === 0) return <p className="empty">No metered usage yet.</p>;
  const W = 420, H = 150, M = { t: 18, r: 8, b: 22, l: 8 };
  const max = Math.max(...days.map((d) => d.total), 0.0001) * 1.15;
  const bw = Math.min(28, (W - M.l - M.r) / days.length - 18);
  const slot = (W - M.l - M.r) / days.length;
  const y = (v: number) => (v / max) * (H - M.t - M.b);
  const base = H - M.b;
  return (
    <div className="costs">
      <div className="legend" style={{ marginBottom: 8 }}>
        <span><i className="swatch" style={{ background: "var(--c-fast)" }} /> News classification (fast model)</span>
        <span><i className="swatch" style={{ background: "var(--c-strong)" }} /> Email and reports (strong model)</span>
        <span><i className="swatch" style={{ background: "var(--c-other)" }} /> Other services</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Daily running cost, ${usd(total)} in total`}>
        {days.map((d, i) => {
          const cx = M.l + slot * i + slot / 2;
          const segs = [
            { k: "fast", v: d.fast },
            { k: "strong", v: d.strong },
            { k: "other", v: d.other },
          ].filter((s) => s.v > 0);
          let acc = 0;
          return (
            <g key={d.day}>
              <title>{`${shortDate(d.day)}: ${usd(d.total, 3)} (fast ${usd(d.fast, 3)}, strong ${usd(d.strong, 3)}, other ${usd(d.other, 3)})`}</title>
              {segs.map((s, j) => {
                const h = Math.max(1, y(s.v) - (j < segs.length - 1 ? 2 : 0));
                const top = base - acc - y(s.v);
                acc += y(s.v);
                const isTop = j === segs.length - 1;
                return isTop ? (
                  <path key={s.k} className={`bar-${s.k}`} d={roundTop(cx - bw / 2, top, bw, h, 3)} />
                ) : (
                  <rect key={s.k} className={`bar-${s.k}`} x={cx - bw / 2} y={top + 2} width={bw} height={h} />
                );
              })}
              <text className="val" x={cx} y={base - acc - 5} textAnchor="middle">{usd(d.total, 2)}</text>
              <g className="axis"><text x={cx} y={H - 6} textAnchor="middle">{shortDate(d.day).slice(0, 6)}</text></g>
            </g>
          );
        })}
        <line className="baseline" x1={M.l} x2={W - M.r} y1={base} y2={base} strokeWidth={1} />
      </svg>
      <p className="g-note">
        {usd(total, 2)} so far{perTrade !== null ? `, ${usd(perTrade, 3)} per trade` : ""}. Daily budget {usd(budgetDaily, 2)}; email, hosting, database and broker run on free tiers and are metered at $0.
      </p>
    </div>
  );
}

function roundTop(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

// ---------------------------------------------------------------- directives

const ACTION_TEXT: Record<string, string> = {
  APPLIED: "Applied",
  REFUSED: "Refused",
  HANDSHAKE_REQUESTED: "Waiting for confirmation",
  HANDSHAKE_CONFIRMED: "Confirmed",
  ANSWERED: "Answered",
  CLARIFY: "Asked to clarify",
  LOGGED: "Logged",
  IGNORED_SENDER: "Ignored: sender not allowed",
};

export function DirectiveLog({ rows }: { rows: DirectiveRow[] }) {
  if (rows.length === 0) return <p className="empty">No emails received. Instructions sent to the system address appear here with what was done about them.</p>;
  return (
    <div className="dlog">
      {rows.map((d) => (
        <div className="dlog-item" key={d.id}>
          <div className="d-head">
            <span className="d-subj">{d.subject || "(no subject)"}</span>
            <span className={`chip`} data-tone={d.action === "APPLIED" ? "state" : d.action === "REFUSED" ? "ink" : undefined}>
              {ACTION_TEXT[d.action] ?? d.action}
              {d.version ? ` as v${d.version}` : ""}
            </span>
          </div>
          <p className="faint" style={{ fontSize: "var(--fs-xs)" }}>
            {d.from}, {day(d.at)} {ist(d.at)} IST / {et(d.at)} ET. {d.ackSent ? "Reply sent." : "No reply sent."}
          </p>
          <blockquote>{d.body.length > 260 ? `${d.body.slice(0, 260)}…` : d.body}</blockquote>
          {(d.applied.length > 0 || d.refused.length > 0) && (
            <ul>
              {d.applied.map((a, i) => (
                <li key={`a${i}`}>Changed {a.label}: {fmt(a.from)} to {fmt(a.to)}</li>
              ))}
              {d.refused.map((r, i) => (
                <li key={`r${i}`}>Not done: {r.reason}</li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

function fmt(v: unknown): string {
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "number") return v > 0 && v < 1 ? `${+(v * 100).toFixed(2)}%` : String(v);
  if (v === null || v === undefined) return "none";
  return String(v);
}

// ---------------------------------------------------------------- rejections

export function RejectionPanel({ r }: { r: Rejections }) {
  if (r.byReason.length === 0) return <p className="empty">Nothing has been turned down yet.</p>;
  const max = r.byReason[0]!.count;
  return (
    <div className="rej">
      {r.byReason.map((x) => (
        <div key={x.reason} style={{ display: "contents" }}>
          <div className="rej-row">
            <span>{reasonLabel(x.reason)}</span>
            <span className="rej-bar">
              <i style={{ width: `${(x.count / max) * 70}%` }} />
              <span className="num">{x.count}</span>
            </span>
          </div>
          <div className="rej-row">
            <span />
            <span className="rej-ex">
              {x.examples.map((e) => `${e.symbol}${e.score !== null && e.tau !== null ? ` ${e.score.toFixed(2)}/${e.tau.toFixed(2)}` : ""}`).join(", ")}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- jobs

export function JobsPanel({ jobs, now }: { jobs: JobHealth[]; now: Date }) {
  return (
    <table className="jobs">
      <tbody>
        {jobs.map((j) => (
          <tr key={j.job}>
            <td>{j.job}</td>
            <td>
              <span className="st" data-ok={j.status === "SUCCESS" ? true : /FAIL|ERROR/.test(j.status) ? false : undefined}>{j.status.toLowerCase().replace(/_/g, " ")}</span>
            </td>
            <td className="r faint">{ago(j.at, now)}</td>
            <td className="r faint num">{j.ms !== null ? `${j.ms} ms` : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
