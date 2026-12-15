/**
 * The system clock. Business logic NEVER calls Date.now() directly (§12.4: gating reads the exchange clock).
 *  - real mode: wall clock (and job gating additionally consults the broker's /v2/clock)
 *  - fake mode: pinned to FAKE_NOW (default Fri 18 Dec 2026, 11:40 ET -- the final pilot session) and
 *    advancing in real time from process start, so seeded data, staleness badges and the gate all agree.
 */
import { env } from "@/lib/env";

type G = typeof globalThis & { __nwClock?: { fixed: Date | null; anchor: number; boot: number } };
const g = globalThis as G;

function state() {
  if (!g.__nwClock) {
    const e = env();
    const anchor = e.useFakes ? Date.parse(e.fakeNow) : NaN;
    g.__nwClock = { fixed: null, anchor: Number.isFinite(anchor) ? anchor : NaN, boot: Date.now() };
  }
  return g.__nwClock;
}

export function now(): Date {
  const s = state();
  if (s.fixed) return new Date(s.fixed);
  if (Number.isFinite(s.anchor)) return new Date(s.anchor + (Date.now() - s.boot));
  return new Date();
}

/** Tests / demos: pin the clock to an instant (null to release). */
export function setClock(at: Date | string | null): void {
  const s = state();
  s.fixed = at === null ? null : new Date(at);
}

export function isSimulatedClock(): boolean {
  const s = state();
  return !!s.fixed || Number.isFinite(s.anchor);
}
