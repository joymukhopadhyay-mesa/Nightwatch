/**
 * Real news adapters (§14). One NewsPort that dispatches on the source's endpoint:
 *   alpaca:news        -> data.alpaca.markets/v1beta1/news (same keys as trading; symbol-tagged at source)
 *   edgar:<atom url>   -> SEC EDGAR current filings (declared User-Agent, ≤10 req/s)
 *   rss:<url>          -> generic RSS / Atom wire or media feed
 *   static:macro       -> scheduled macro calendar (seeded constant)
 * Failures throw; the ingest job isolates each source so one dead feed cannot stop the others.
 */
import type { NewsPort, RawNewsItem, SourceDescriptor } from "@/lib/ports";
import { macroCalendar } from "@/lib/sources/macro";

export interface RealNewsConfig {
  alpacaKeyId: string;
  alpacaSecret: string;
  alpacaDataUrl: string;
  edgarUserAgent: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, e) => ENTITIES[e.toLowerCase()] ?? m);
}
export function stripHtml(s: string): string {
  return decodeXml(s)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function tag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1]!.trim() : null;
}
function attr(block: string, name: string, a: string): string | null {
  const m = block.match(new RegExp(`<${name}\\b[^>]*\\b${a}="([^"]+)"`, "i"));
  return m ? decodeXml(m[1]!) : null;
}

/** Parse RSS 2.0 <item> or Atom <entry> blocks. */
export function parseFeed(xml: string): { title: string; link: string; published: Date | null; summary: string; guid: string | null; category: string | null }[] {
  const blocks = [...xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].map((m) => m[0]);
  return blocks.map((b) => {
    const link = attr(b, "link", "href") ?? stripHtml(tag(b, "link") ?? "");
    const date = tag(b, "pubDate") ?? tag(b, "updated") ?? tag(b, "published") ?? tag(b, "dc:date");
    const d = date ? new Date(stripHtml(date)) : null;
    return {
      title: stripHtml(tag(b, "title") ?? ""),
      link,
      published: d && !Number.isNaN(d.getTime()) ? d : null,
      summary: stripHtml(tag(b, "description") ?? tag(b, "summary") ?? tag(b, "content") ?? "").slice(0, 2000),
      guid: stripHtml(tag(b, "guid") ?? tag(b, "id") ?? "") || null,
      category: attr(b, "category", "term") ?? (tag(b, "category") ? stripHtml(tag(b, "category")!) : null),
    };
  });
}

async function get(url: string, headers: Record<string, string>, timeoutMs = 12_000): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`) as Error & { status?: number; retryAfterSec?: number };
      err.status = res.status;
      const ra = res.headers.get("retry-after");
      if (ra) {
        const sec = /^\d+$/.test(ra.trim()) ? Number(ra) : Math.round((Date.parse(ra) - Date.now()) / 1000);
        if (Number.isFinite(sec) && sec > 0) err.retryAfterSec = sec;
      }
      throw err;
    }
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

export class RealNews implements NewsPort {
  readonly mode = "real" as const;
  constructor(private cfg: RealNewsConfig) {}

  async fetch(source: SourceDescriptor, since: Date, now: Date): Promise<RawNewsItem[]> {
    const ep = source.endpoint ?? "";
    if (ep === "alpaca:news") return this.alpaca(since);
    if (ep.startsWith("edgar:")) return this.edgar(ep.slice(6), since);
    if (ep.startsWith("rss:")) return this.rss(ep.slice(4), since);
    if (ep === "static:macro") return macroCalendar().filter((m) => m.publishedAt > since && m.publishedAt <= now);
    throw new Error(`unknown source endpoint "${ep}"`);
  }

  private async alpaca(since: Date): Promise<RawNewsItem[]> {
    if (!this.cfg.alpacaKeyId) throw new Error("Alpaca news needs ALPACA_KEY_ID / ALPACA_SECRET_KEY");
    const out: RawNewsItem[] = [];
    let token: string | null = null;
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ start: since.toISOString(), limit: "50", sort: "asc", include_content: "false" });
      if (token) q.set("page_token", token);
      const body = JSON.parse(await get(`${this.cfg.alpacaDataUrl}/v1beta1/news?${q}`, { "APCA-API-KEY-ID": this.cfg.alpacaKeyId, "APCA-API-SECRET-KEY": this.cfg.alpacaSecret })) as {
        news: { id: number; headline: string; summary: string; url: string; source: string; created_at: string; symbols: string[] }[];
        next_page_token: string | null;
      };
      for (const n of body.news ?? []) {
        out.push({ externalId: `alpaca-${n.id}`, headline: n.headline, summary: n.summary || null, url: n.url || `https://www.benzinga.com/search?q=${encodeURIComponent(n.headline)}`, publisher: n.source || "benzinga", publishedAt: new Date(n.created_at), symbols: n.symbols ?? [], raw: n });
      }
      token = body.next_page_token;
      if (!token) break;
    }
    return out;
  }

  private async edgar(url: string, since: Date): Promise<RawNewsItem[]> {
    const xml = await get(url, { "User-Agent": this.cfg.edgarUserAgent, Accept: "application/atom+xml" });
    return parseFeed(xml)
      .filter((e) => e.published && e.published > since)
      .map((e) => {
        // "8-K - ACME CORP (0001234567) (Filer)"
        const cik = e.title.match(/\((\d{10})\)/)?.[1] ?? null;
        const form = e.title.split(" - ")[0]?.trim() ?? "";
        return { externalId: e.guid, headline: e.title, summary: `${form} filing. ${e.summary}`.slice(0, 2000), url: e.link, publisher: "SEC EDGAR", publishedAt: e.published!, symbols: [], cik, raw: e };
      });
  }

  private async rss(url: string, since: Date): Promise<RawNewsItem[]> {
    const xml = await get(url, { "User-Agent": "Mozilla/5.0 (compatible; NightwatchPaperBot/1.0)", Accept: "application/rss+xml, application/atom+xml, text/xml" });
    const host = new URL(url).hostname.replace(/^www\./, "");
    return parseFeed(xml)
      .filter((e) => e.published && e.published > since && e.title && e.link)
      .map((e) => {
        if (host === "news.google.com") {
          const g = splitGoogleNewsTitle(e.title);
          // Google's description is a block of related-coverage links, not a summary.
          return { externalId: e.guid ?? e.link, headline: g.headline, summary: null, url: e.link, publisher: g.publisher ?? host, publishedAt: e.published!, symbols: [], raw: e };
        }
        return { externalId: e.guid ?? e.link, headline: e.title, summary: e.summary || null, url: e.link, publisher: host, publishedAt: e.published!, symbols: [], raw: e };
      });
  }
}

/**
 * Google News titles read "Headline - Publisher". The suffix is split off so cross-source dedupe compares like with like
 * (the same story from MarketWatch directly must still match), and the original outlet is kept as the publisher.
 */
export function splitGoogleNewsTitle(title: string): { headline: string; publisher: string | null } {
  const i = title.lastIndexOf(" - ");
  if (i <= 0) return { headline: title, publisher: null };
  const publisher = title.slice(i + 3).trim();
  // A real outlet name is short; a long tail is part of the headline itself.
  if (!publisher || publisher.length > 60) return { headline: title, publisher: null };
  return { headline: title.slice(0, i).trim(), publisher };
}

// ---------------------------------------------------------------- EDGAR CIK -> ticker (cached per process)
let cikMap: Map<string, string> | null = null;
export async function cikToTicker(cik: string, userAgent: string): Promise<string | null> {
  if (!cikMap) {
    try {
      const j = JSON.parse(await get("https://www.sec.gov/files/company_tickers.json", { "User-Agent": userAgent })) as Record<string, { cik_str: number; ticker: string }>;
      cikMap = new Map(Object.values(j).map((r) => [String(r.cik_str).padStart(10, "0"), r.ticker.toUpperCase()]));
    } catch {
      cikMap = new Map();
    }
  }
  return cikMap.get(cik.padStart(10, "0")) ?? null;
}
