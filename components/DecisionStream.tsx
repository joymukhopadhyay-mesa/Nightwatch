import type { StreamEntry, StreamKind, TradeStory } from "@/lib/queries";
import { et, ist, reasonLabel } from "@/lib/format";
import { shortDay, ET } from "@/lib/time";
import { TradeStoryBody } from "./TradeStory";

const KIND_NAME: Record<StreamKind, string> = {
  cycle: "Cycle completed",
  classified: "Classified",
  traded: "Traded",
  rejected: "Rejected",
  exited: "Exited",
  directive: "Directive received",
  policy: "Policy changed",
  risk: "Risk event",
};

export function DecisionStream({ entries, stories, liveCycleId }: { entries: StreamEntry[]; stories: Map<string, TradeStory>; liveCycleId?: string | null }) {
  if (entries.length === 0) return <p className="empty">Nothing has happened yet. The first entries appear when the news poll and trade cycle run during US market hours.</p>;
  const groups: { day: string; items: StreamEntry[] }[] = [];
  for (const e of entries) {
    const d = shortDay(e.at, ET);
    if (groups.at(-1)?.day !== d) groups.push({ day: d, items: [] });
    groups.at(-1)!.items.push(e);
  }
  return (
    <div>
      {groups.map((g) => (
        <section key={g.day} aria-label={g.day}>
          <h3 className="stream-day">{g.day}</h3>
          <ol className="stream">
            {g.items.map((e) => (
              <li key={e.id} className={`entry${e.id === liveCycleId ? " cycle-live" : ""}`} data-kind={e.kind} data-emph={!!e.emphasis} data-entry-id={e.id}>
                <details>
                  <summary>
                    <span className="time num">
                      {ist(e.at)} <small>{et(e.at)} ET</small>
                    </span>
                    <span className="mk" data-k={e.kind} role="img" aria-label={KIND_NAME[e.kind]} title={KIND_NAME[e.kind]} />
                    <span className="line">{e.line}</span>
                    <span className="chev" aria-hidden>›</span>
                  </summary>
                  <EntryBody e={e} story={e.tradeId ? stories.get(e.tradeId) : undefined} />
                </details>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

function EntryBody({ e, story }: { e: StreamEntry; story?: TradeStory }) {
  if ((e.kind === "traded" || e.kind === "exited") && story) return <TradeStoryBody t={story} />;
  const d = e.detail as Record<string, unknown>;
  if (e.kind === "cycle") {
    const f = d.funnel as { read: number; tickers: number; actionable: number; traded: number };
    const rej = Object.entries((d.rejected as Record<string, number>) ?? {});
    return (
      <div className="entry-body">
        <div className="funnel" aria-label="Cycle funnel">
          <div><b className="num">{f.read}</b><span>items read</span></div>
          <div><b className="num">{f.tickers}</b><span>named a US stock</span></div>
          <div><b className="num">{f.actionable}</b><span>worth scoring</span></div>
          <div><b className="num">{f.traded}</b><span>traded</span></div>
        </div>
        {rej.length > 0 && <p>Passed over: {rej.map(([k, v]) => `${v} ${reasonLabel(k)}`).join(", ")}.</p>}
        {typeof d.tau === "number" && <p>Conviction bar this cycle: {(d.tau as number).toFixed(2)}.</p>}
      </div>
    );
  }
  if (e.kind === "classified" || e.kind === "rejected") {
    return (
      <div className="entry-body">
        {typeof d.headline === "string" && <p className="read" style={{ fontSize: "1rem" }}>{d.headline as string}</p>}
        {typeof d.rationale === "string" && <p>{d.rationale as string}</p>}
        {typeof d.url === "string" && (
          <p>
            <a href={d.url as string}>Open the source</a>
          </p>
        )}
      </div>
    );
  }
  if (e.kind === "directive") {
    const applied = (d.applied as { label: string; from: unknown; to: unknown }[]) ?? [];
    const refused = (d.refused as { reason: string }[]) ?? [];
    return (
      <div className="entry-body">
        {applied.length > 0 && <p>Applied: {applied.map((a) => `${a.label} ${fmt(a.from)} → ${fmt(a.to)}`).join("; ")}.</p>}
        {refused.map((r, i) => (
          <p key={i}>Refused: {r.reason}</p>
        ))}
        {applied.length === 0 && refused.length === 0 && <p>Intent: {String(d.intent ?? "unknown").toLowerCase()}.</p>}
      </div>
    );
  }
  if (e.kind === "risk") {
    return (
      <div className="entry-body">
        <p>{JSON.stringify(d.computed ?? {}).slice(0, 400)}</p>
      </div>
    );
  }
  return <div className="entry-body"><p>Recorded in the audit log.</p></div>;
}

function fmt(v: unknown): string {
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "number") return v < 1 && v > 0 ? `${+(v * 100).toFixed(2)}%` : String(v);
  if (v === null || v === undefined) return "none";
  return String(v);
}
