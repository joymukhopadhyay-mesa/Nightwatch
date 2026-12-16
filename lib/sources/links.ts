/**
 * News-link hygiene. Some feeds (Alpaca/Benzinga for Business Wire releases) give the publisher's section listing instead of the
 * article. A reader who follows such a link lands on a list of press releases, not the event behind the trade. For those, the
 * trade links to our own evidence page, which shows the stored headline, source, time and text, and names the publisher page.
 */

/** True when the URL is a listing, search or home page rather than a single article. Conservative: unknown shapes count as articles. */
export function isListingUrl(url: string | null | undefined): boolean {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  if (path === "") return true; // site home page
  if (/^\/search(\/|$)/i.test(path) || u.searchParams.has("q")) return true; // search results (also our own fallback when a feed gave no link)
  if (host === "businesswire.com" && /^\/newsroom(\/|$)/i.test(path)) return true; // /newsroom/industry/... section pages; articles live under /news/home/
  return false;
}

/** The href to show for a news item: the publisher's article when it is one, otherwise our evidence page for the stored item. */
export function readableLink(url: string, externalId: string | null | undefined): string {
  return isListingUrl(url) && externalId ? `/evidence/ext/${encodeURIComponent(externalId)}` : url;
}

/** Statuses meaning "the site refused our automated visit", which says nothing about whether the page exists. */
export const BLOCKED_STATUSES = new Set([401, 403, 429]);
