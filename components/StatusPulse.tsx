import type { Status } from "@/lib/queries";
import { ago, et, ist } from "@/lib/format";
import { shortDay, ET } from "@/lib/time";

/** One line that says what the system is doing right now. The lime pulse means "watching the market live". */
export function StatusPulse({ status }: { status: Status | null }) {
  if (!status)
    return (
      <span className="pulse-wrap">
        <span className="pulse">
          <span className="pulse-dot" aria-hidden /> Status unavailable
        </span>
      </span>
    );
  const s = status;
  let text: string;
  let sub: string | null = null;
  let live = false;
  let paused = false;
  if (!s.tradingEnabled) {
    paused = true;
    text = "Paused";
    sub = "No new positions";
  } else if (s.haltedUntil) {
    paused = true;
    text = "Loss limit hit";
    sub = "No new positions today";
  } else if (s.pilot.finished) {
    text = "Pilot finished";
  } else if (s.marketOpen) {
    live = true;
    text = "Watching the market";
    sub = `${et(s.now)} ET · ${ist(s.now)} IST`;
  } else {
    text = "Market closed";
    sub = s.nextOpen ? `Opens ${shortDay(s.nextOpen, ET)} ${et(s.nextOpen)} ET` : null;
  }
  return (
    <span className="pulse-wrap">
      <span className="pulse" data-live={live} data-paused={paused} role="status">
        <span className="pulse-dot" aria-hidden />
        <span className="pulse-text">
          <b>{text}</b>
          {sub && <span>{sub}</span>}
        </span>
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
