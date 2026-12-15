import type { Status } from "@/lib/queries";
import { ago, et, ist } from "@/lib/format";
import { shortDay, ET } from "@/lib/time";

/** One line that says what the system is doing right now. The violet pulse means "watching the market live". */
export function StatusPulse({ status }: { status: Status | null }) {
  if (!status) return <span className="pulse"><span className="pulse-dot" aria-hidden /> Status unavailable</span>;
  const s = status;
  let text: string;
  let live = false;
  let paused = false;
  if (!s.tradingEnabled) {
    paused = true;
    text = "Paused: no new positions";
  } else if (s.haltedUntil) {
    paused = true;
    text = "Loss limit hit: no new positions today";
  } else if (s.pilot.finished) {
    text = "Pilot finished";
  } else if (s.marketOpen) {
    live = true;
    text = `Watching the market, ${et(s.now)} ET / ${ist(s.now)} IST`;
  } else {
    text = s.nextOpen ? `Market closed; opens ${shortDay(s.nextOpen, ET)} ${et(s.nextOpen)} ET` : "Market closed";
  }
  return (
    <span className="pulse-wrap" style={{ display: "inline-flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
      <span className="pulse" data-live={live} data-paused={paused} role="status">
        <span className="pulse-dot" aria-hidden />
        {text}
      </span>
      <Freshness at={s.lastSnapshotAt} now={s.now} stale={s.stale} />
    </span>
  );
}

export function Freshness({ at, now, stale }: { at: Date | null; now: Date; stale: boolean }) {
  return (
    <span className="fresh" data-stale={stale} title={at ? at.toISOString() : undefined}>
      {at ? `Updated ${ago(at, now)}` : "No data yet"}
      {stale && at ? <span className="sr-only">: data is older than 20 minutes</span> : null}
    </span>
  );
}
