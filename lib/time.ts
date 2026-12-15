/**
 * Time helpers. All storage is UTC; all business logic is expressed against the exchange calendar;
 * all human-facing output shows both ET and IST (§4.3 "Time is explicit", INV-11).
 * Pure functions -- no clock reads here.
 */

export const ET = "America/New_York";
export const IST = "Asia/Kolkata";

const partsCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    });
    partsCache.set(tz, f);
  }
  return f;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: string;
}

export function zonedParts(d: Date, tz: string): ZonedParts {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(d)) p[x.type] = x.value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: p.weekday ?? "",
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Calendar date (YYYY-MM-DD) of an instant in a zone. The trading date is the ET date. */
export function zonedDate(d: Date, tz: string = ET): string {
  const p = zonedParts(d, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Offset in minutes of tz at instant d (e.g. -300 for EST). */
export function tzOffsetMinutes(d: Date, tz: string): number {
  const p = zonedParts(d, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
}

/** Convert a wall-clock time in tz to a UTC instant (DST-aware). */
export function zonedToUtc(date: string, hhmm: string, tz: string): Date {
  const [y, m, dd] = date.split("-").map(Number) as [number, number, number];
  const [hh, mm] = hhmm.split(":").map(Number) as [number, number];
  const guess = new Date(Date.UTC(y, m - 1, dd, hh, mm));
  const off1 = tzOffsetMinutes(guess, tz);
  const first = new Date(guess.getTime() - off1 * 60000);
  const off2 = tzOffsetMinutes(first, tz);
  return off1 === off2 ? first : new Date(guess.getTime() - off2 * 60000);
}

export function hhmm(d: Date, tz: string): string {
  const p = zonedParts(d, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Wed 16 Dec" */
export function shortDay(d: Date, tz: string = ET): string {
  const p = zonedParts(d, tz);
  return `${p.weekday} ${p.day} ${MONTHS[p.month - 1]}`;
}

/** "Wed 16 Dec" from a YYYY-MM-DD trading date. */
export function shortDate(date: string): string {
  return shortDay(new Date(`${date}T17:00:00Z`), ET);
}

/** "21:14 IST · 10:44 ET" */
export function dualTime(d: Date): string {
  return `${hhmm(d, IST)} IST · ${hhmm(d, ET)} ET`;
}

/** Day of week 0=Sun..6=Sat for a YYYY-MM-DD date string. */
export function dayOfWeek(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Add n calendar days to a YYYY-MM-DD date string (used only for building calendars, never for holds). */
export function addCalendarDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function minutesBetween(a: Date, b: Date): number {
  return (b.getTime() - a.getTime()) / 60000;
}

export function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(String(v));
}
