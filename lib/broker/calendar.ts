/**
 * Exchange-calendar arithmetic (§22.3, INV-5, INV-11). Pure: the calendar is an input, never fetched here.
 * The ONLY module allowed to reason about "trading days". Naive date arithmetic for holds is forbidden.
 */
import { addCalendarDays, dayOfWeek, zonedDate, zonedToUtc, ET } from "@/lib/time";

export interface Session {
  date: string; // YYYY-MM-DD (ET trading date)
  openAt: Date; // UTC instant
  closeAt: Date; // UTC instant
  isEarlyClose: boolean;
}

export class CalendarError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "CalendarError";
  }
}

// NYSE full-day closures and early (13:00 ET) closes, 2026-2027. Used to seed market_calendar when the
// broker calendar is unavailable (fakes / no keys); with keys, /v2/calendar is authoritative.
const NYSE_HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03",
  "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05",
  "2027-09-06", "2027-11-25", "2027-12-24",
]);
const NYSE_EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);

export function buildNyseCalendar(from: string, to: string): Session[] {
  const out: Session[] = [];
  for (let d = from; d <= to; d = addCalendarDays(d, 1)) {
    const dow = dayOfWeek(d);
    if (dow === 0 || dow === 6 || NYSE_HOLIDAYS.has(d)) continue;
    const early = NYSE_EARLY_CLOSE.has(d);
    out.push({ date: d, openAt: zonedToUtc(d, "09:30", ET), closeAt: zonedToUtc(d, early ? "13:00" : "16:00", ET), isEarlyClose: early });
  }
  return out;
}

function sorted(cal: Session[]): Session[] {
  return [...cal].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export function isTradingDay(cal: Session[], date: string): boolean {
  return cal.some((s) => s.date === date);
}

export function sessionFor(cal: Session[], date: string): Session | undefined {
  return cal.find((s) => s.date === date);
}

/** The session `n` trading days after `date` (n >= 0). `date` must itself be a trading day. */
export function addTradingDays(cal: Session[], date: string, n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new CalendarError(`n must be a non-negative integer, got ${n}`);
  const s = sorted(cal);
  const idx = s.findIndex((x) => x.date === date);
  if (idx < 0) throw new CalendarError(`${date} is not a trading day in the supplied calendar`);
  const target = s[idx + n];
  if (!target) throw new CalendarError(`calendar does not extend ${n} sessions beyond ${date}`);
  return target.date;
}

/**
 * planned_exit = min(calendar[entry_index + max_hold_days].date, PILOT_LAST_DAY)  (§22.3)
 * max_hold is hard-capped at 3 here as well as in the policy validator (INV-9 defence in depth).
 * If the calendar does not reach far enough, the pilot end date is used (it is always the binding clamp then).
 */
export function plannedExitDate(cal: Session[], entryDate: string, maxHoldDays: number, pilotLastDay: string): string {
  const hold = Math.max(1, Math.min(3, Math.floor(maxHoldDays)));
  let raw: string;
  try {
    raw = addTradingDays(cal, entryDate, hold);
  } catch (e) {
    if (e instanceof CalendarError && isTradingDay(cal, entryDate)) raw = pilotLastDay;
    else throw e;
  }
  return raw < pilotLastDay ? raw : pilotLastDay;
}

/** Trading sessions elapsed from entry date to exit date (0 = same-day round trip). */
export function holdingSessions(cal: Session[], entryDate: string, exitDate: string): number {
  if (exitDate < entryDate) throw new CalendarError("exit before entry");
  return sorted(cal).filter((s) => s.date > entryDate && s.date <= exitDate).length;
}

/** Trading sessions in [from, to] inclusive. */
export function sessionsInRange(cal: Session[], from: string, to: string): Session[] {
  return sorted(cal).filter((s) => s.date >= from && s.date <= to);
}

export interface MarketState {
  isOpen: boolean;
  tradingDate: string; // ET date of `now`
  session: Session | null; // today's session, if any
  minutesSinceOpen: number | null;
  minutesToClose: number | null;
  nextOpen: Date | null;
}

export function marketState(cal: Session[], now: Date): MarketState {
  const today = zonedDate(now, ET);
  const session = sessionFor(cal, today) ?? null;
  const isOpen = !!session && now >= session.openAt && now < session.closeAt;
  const next = sorted(cal).find((s) => s.openAt > now) ?? null;
  return {
    isOpen,
    tradingDate: today,
    session,
    minutesSinceOpen: session ? (now.getTime() - session.openAt.getTime()) / 60000 : null,
    minutesToClose: session ? (session.closeAt.getTime() - now.getTime()) / 60000 : null,
    nextOpen: next?.openAt ?? null,
  };
}

/** Index (1-based) of a session within the pilot window, and the window size. */
export function pilotProgress(cal: Session[], start: string, end: string, today: string): { sessionIndex: number; totalSessions: number; entrySessionsTotal: number; entrySessionsElapsed: number } {
  const window = sessionsInRange(cal, start, end);
  const total = window.length;
  const idx = window.findIndex((s) => s.date === today);
  const sessionIndex = idx >= 0 ? idx + 1 : today > end ? total : 0;
  // The final session permits no entries (RG-16), so entry sessions = total - 1.
  const entryTotal = Math.max(1, total - 1);
  const elapsed = Math.min(entryTotal, Math.max(0, today > end ? entryTotal : idx >= 0 ? idx : 0));
  return { sessionIndex, totalSessions: total, entrySessionsTotal: entryTotal, entrySessionsElapsed: elapsed };
}
