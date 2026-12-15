/**
 * Scheduled macro calendar (FR-103). Lets the system distinguish a market-wide move from company news and
 * set macro_day=true on release days. Dates are the published BLS/Fed schedule as understood at build time;
 * verify before the window (ASSUMPTIONS.md).
 */
import type { RawNewsItem } from "@/lib/ports";
import { zonedToUtc, ET } from "@/lib/time";

const RELEASES: { date: string; time: string; name: string; url: string }[] = [
  { date: "2026-12-10", time: "08:30", name: "November CPI release (BLS)", url: "https://www.bls.gov/schedule/news_release/cpi.htm" },
  { date: "2026-12-11", time: "08:30", name: "November PPI release (BLS)", url: "https://www.bls.gov/schedule/news_release/ppi.htm" },
  { date: "2026-12-16", time: "14:00", name: "FOMC rate decision and statement", url: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm" },
  { date: "2026-12-17", time: "08:30", name: "Weekly initial jobless claims (DOL)", url: "https://www.dol.gov/ui/data.pdf" },
  { date: "2027-01-08", time: "08:30", name: "December employment situation / payrolls (BLS)", url: "https://www.bls.gov/schedule/news_release/empsit.htm" },
];

export function macroCalendar(): RawNewsItem[] {
  return RELEASES.map((r) => ({
    externalId: `macro-${r.date}-${r.name.slice(0, 12)}`,
    headline: `Scheduled: ${r.name}`,
    summary: `Scheduled macroeconomic release. Index-level moves on this day are attributed to the release, not to single-name news.`,
    url: r.url,
    publisher: "Macro calendar",
    publishedAt: zonedToUtc(r.date, r.time, ET),
    symbols: ["SPY"],
    raw: r,
  }));
}

export function isMacroDay(etDate: string): boolean {
  return RELEASES.some((r) => r.date === etDate);
}
