/**
 * Ingestion (§15): fetch every enabled source in isolation, deduplicate (L1 provider id, L2 lexical similarity on the
 * same symbol, L3 exact content), resolve entities to validated US-listed symbols, persist.
 */
import { createHash } from "node:crypto";
import type { Db, Queryable } from "@/lib/db/client";
import { log, currentRunId } from "@/lib/log";
import type { BrokerPort, LlmPort, NewsPort, RawNewsItem, SourceDescriptor } from "@/lib/ports";
import { looksLeveragedOrInverse } from "@/lib/risk/gate";
import { UNIVERSE } from "@/lib/seed/universe";
import { cikToTicker } from "@/lib/sources/real";
import { meterLlm } from "@/lib/services/costs";
import { activePolicy } from "@/lib/services/state";
import { env } from "@/lib/env";

const STOP = new Set("a an the of for to in on at by with and or from as is are be its it this that after over into new says said will has have inc corp co ltd plc".split(" "));
export function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z0-9$%. ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)));
}
/** Dice coefficient over content-word sets. */
export function similarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return (2 * inter) / (A.size + B.size);
}
export const L2_THRESHOLD = 0.6;

export function normaliseHeadline(h: string): string {
  return h.toLowerCase().replace(/\s+/g, " ").replace(/[^a-z0-9 ]/g, "").trim();
}

const SYMBOL_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;
const EXCHANGE_TAG = /\((?:NASDAQ|Nasdaq|NYSE|NYSE American|AMEX|NYSE Arca)(?:\s?[A-Z]{2})?:\s*([A-Z]{1,5}(?:\.[A-Z])?)\)/g;
const CASHTAG = /\$([A-Z]{1,5})\b/g;

interface AssetRow {
  symbol: string;
  name: string;
  tradable: boolean;
  leveraged_or_inverse: boolean;
}

export interface Resolution {
  symbols: string[];
  method: "PROVIDER" | "CIK" | "REGEX" | "DICTIONARY" | "MODEL" | null;
  conf: number;
  excluded?: string;
}

/** Validate a candidate symbol: known to the asset cache, or confirmed by the broker (then cached). */
async function validSymbol(q: Queryable, broker: BrokerPort | null, sym: string): Promise<AssetRow | null> {
  if (!SYMBOL_RE.test(sym)) return null;
  const cached = (await q.query<AssetRow>(`SELECT symbol, name, tradable, leveraged_or_inverse FROM assets WHERE symbol = $1`, [sym]))[0];
  if (cached) return cached;
  if (!broker) return null;
  try {
    const a = await broker.getAsset(sym);
    if (!a) return null;
    const lev = looksLeveragedOrInverse(a.name);
    await q.query(`INSERT INTO assets (symbol, name, exchange, tradable, leveraged_or_inverse, updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (symbol) DO NOTHING`, [a.symbol, a.name, a.exchange, a.tradable && a.status === "active", lev, new Date().toISOString()]);
    return { symbol: a.symbol, name: a.name, tradable: a.tradable, leveraged_or_inverse: lev };
  } catch {
    return null;
  }
}

export async function resolveEntities(q: Queryable, ports: { broker: BrokerPort | null; llm: LlmPort | null }, it: RawNewsItem, edgarUA: string): Promise<Resolution> {
  const accept = async (cands: string[], method: Resolution["method"], conf: number): Promise<Resolution | null> => {
    const out: string[] = [];
    let excluded: string | undefined;
    for (const s of [...new Set(cands.map((c) => c.toUpperCase()))].slice(0, 5)) {
      const a = await validSymbol(q, ports.broker, s);
      if (!a) continue;
      if (a.leveraged_or_inverse) {
        excluded = "INSTRUMENT_EXCLUDED";
        continue;
      }
      out.push(a.symbol);
    }
    if (out.length) return { symbols: out, method, conf };
    return excluded ? { symbols: [], method, conf, excluded } : null;
  };
  // 1. provider tag
  if (it.symbols.length) {
    const r = await accept(it.symbols, "PROVIDER", 1);
    if (r) return r;
  }
  // 2. CIK (EDGAR)
  if (it.cik) {
    const fromUniverse = UNIVERSE.find((u) => u.cik && Number(u.cik) === Number(it.cik))?.symbol;
    const sym = fromUniverse ?? (env().modes.news === "real" ? await cikToTicker(it.cik, edgarUA).catch(() => null) : null);
    if (sym) {
      const r = await accept([sym], "CIK", 1);
      if (r) return r;
    }
  }
  // 3. exchange tags / cashtags
  const text = `${it.headline} ${it.summary ?? ""}`;
  const tagged = [...text.matchAll(EXCHANGE_TAG)].map((m) => m[1]!).concat([...text.matchAll(CASHTAG)].map((m) => m[1]!));
  if (tagged.length) {
    const r = await accept(tagged, "REGEX", 0.9);
    if (r) return r;
  }
  // 4. dictionary: company names in the asset cache
  const assets = await q.query<{ symbol: string; name: string }>(`SELECT symbol, name FROM assets WHERE tradable`);
  const lower = text.toLowerCase();
  const dict = assets.filter((a) => {
    const n = a.name.toLowerCase().replace(/[,.]| inc| corp(oration)?| ltd| plc| holdings?| class [a-z]/g, "").trim();
    return n.length >= 5 && lower.includes(n);
  }).map((a) => a.symbol);
  if (dict.length) {
    const r = await accept(dict, "DICTIONARY", 0.8);
    if (r) return r;
  }
  // 5. model -- output validated like any other untrusted candidate
  if (ports.llm) {
    try {
      const res = await ports.llm.resolveTickers(it.headline, it.summary ?? "");
      await meterLlm(q, res.usage, "resolve_tickers");
      const r = await accept(res.value, "MODEL", 0.7);
      if (r) return r;
    } catch (e) {
      log.warn("ingest.resolve_model_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { symbols: [], method: null, conf: 0 };
}

/**
 * Source pacing (A-PACING). Some hosts give little that is new per poll and refuse frequent polling, so they are asked
 * at most every N minutes. Any rate-limit reply (429/503) makes the source wait: Retry-After if given, else 30 minutes
 * doubling with each consecutive refusal, capped at 4 hours. Nothing is spoofed or retried around the refusal.
 */
export const MIN_POLL_MINUTES: Record<string, number> = { "news.google.com": 30 };
const BACKOFF_BASE_MIN = 30;
const BACKOFF_CAP_MIN = 240;

function endpointHost(endpoint: string | null): string | null {
  const m = endpoint?.match(/https?:\/\/([^/]+)/);
  return m ? m[1]!.replace(/^www\./, "").toLowerCase() : null;
}

/** Minutes to wait after a refusal; null when the error is not a rate limit. */
export function backoffMinutes(err: unknown, consecutiveFailures: number): number | null {
  const e = err as { status?: number; retryAfterSec?: number; message?: string };
  const status = e?.status ?? Number(/HTTP (\d{3})/.exec(e?.message ?? "")?.[1]);
  if (status !== 429 && status !== 503) return null;
  const exp = Math.min(BACKOFF_CAP_MIN, BACKOFF_BASE_MIN * 2 ** Math.max(0, consecutiveFailures));
  const ra = e?.retryAfterSec ? Math.ceil(e.retryAfterSec / 60) : 0;
  return Math.min(BACKOFF_CAP_MIN, Math.max(exp, ra));
}

export interface IngestResult {
  bySource: Record<string, { fetched: number; inserted: number; duplicates: number; error?: string; waitingUntil?: string }>;
  fetched: number;
  inserted: number;
  duplicates: number;
  failedSources: number;
}

export async function runIngest(db: Db, ports: { news: NewsPort; broker: BrokerPort | null; llm: LlmPort | null }, now: Date): Promise<IngestResult> {
  const pol = await activePolicy(db);
  const sources = await db.query<{ id: number; name: string; kind: string; tier: string; endpoint: string | null; publisher_key: string | null; enabled: boolean; suspended_at: string | null; high_water_mark: string | null; consecutive_failures: number; next_poll_after: string | null }>(
    `SELECT id, name, kind, tier, endpoint, publisher_key, enabled, suspended_at, high_water_mark, consecutive_failures, next_poll_after FROM sources ORDER BY id`,
  );
  const out: IngestResult = { bySource: {}, fetched: 0, inserted: 0, duplicates: 0, failedSources: 0 };
  const windowStart = new Date(now.getTime() - pol.params.dedupe_window_hours * 3600_000);
  const ua = env().edgarUserAgent;

  for (const s of sources) {
    if (!s.enabled || s.suspended_at || pol.params.source_enabled[s.name] === false) continue;
    const desc: SourceDescriptor = { id: s.id, name: s.name, kind: s.kind, tier: s.tier, endpoint: s.endpoint, publisherKey: s.publisher_key };
    const since = s.high_water_mark ? new Date(s.high_water_mark) : new Date(now.getTime() - 2 * 3600_000);
    const stat = { fetched: 0, inserted: 0, duplicates: 0 } as IngestResult["bySource"][string];
    if (s.next_poll_after && new Date(s.next_poll_after) > now) {
      stat.waitingUntil = new Date(s.next_poll_after).toISOString();
      out.bySource[s.name] = stat;
      continue;
    }
    const minGap = MIN_POLL_MINUTES[endpointHost(s.endpoint) ?? ""] ?? 0;
    try {
      const items = await ports.news.fetch(desc, since, now);
      stat.fetched = items.length;
      let hwm = since;
      for (const it of items) {
        if (it.publishedAt > hwm) hwm = it.publishedAt;
        // L1 -- same provider id from the same source
        if (it.externalId) {
          const seen = await db.query(`SELECT 1 FROM news_items WHERE source_id = $1 AND external_id = $2 LIMIT 1`, [s.id, it.externalId]);
          if (seen.length) {
            stat.duplicates++;
            continue;
          }
        }
        const hash = createHash("sha1").update(`${s.id}|${normaliseHeadline(it.headline)}|${it.url}`).digest("hex");
        const res = s.tier === "SCHEDULED" ? { symbols: ["SPY"], method: "PROVIDER" as const, conf: 1 } : await resolveEntities(db, ports, it, ua);
        // L3 exact and L2 similar headline on the same symbol within the dedupe window, any source
        let dupOf: string | null = null;
        if (res.symbols.length) {
          const recent = await db.query<{ id: string; headline: string }>(
            `SELECT id, headline FROM news_items WHERE duplicate_of IS NULL AND published_at >= $1 AND symbols && $2::text[] ORDER BY published_at LIMIT 200`,
            [windowStart.toISOString(), `{${res.symbols.join(",")}}`],
          );
          const hit = recent.find((r) => normaliseHeadline(r.headline) === normaliseHeadline(it.headline) || similarity(r.headline, it.headline) >= L2_THRESHOLD);
          if (hit) dupOf = hit.id;
        }
        const status = dupOf ? "DISCARDED" : res.symbols.length ? "NEW" : "DISCARDED";
        const reason = dupOf ? "DUPLICATE" : res.symbols.length ? null : (res.excluded ?? "NO_TICKER");
        const ins = await db.query(
          `INSERT INTO news_items (source_id, external_id, content_hash, headline, body_excerpt, url, publisher, published_at, symbols, resolution_method, resolution_conf, duplicate_of, status, discard_reason, raw, run_id, ingested_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (content_hash) DO NOTHING RETURNING id`,
          [s.id, it.externalId, hash, it.headline.slice(0, 500), (it.summary ?? "").slice(0, 2000), it.url, it.publisher ?? s.name, it.publishedAt.toISOString(), `{${res.symbols.join(",")}}`, res.method, res.conf, dupOf, status, reason, JSON.stringify({ cik: it.cik ?? null }), currentRunId(), now.toISOString()],
        );
        if (!ins.length || dupOf) stat.duplicates++;
        else stat.inserted++;
      }
      await db.query(`UPDATE sources SET high_water_mark = $2, last_success_at = $3, consecutive_failures = 0, next_poll_after = $4 WHERE id = $1`, [
        s.id, hwm.toISOString(), now.toISOString(), minGap ? new Date(now.getTime() + minGap * 60_000).toISOString() : null,
      ]);
    } catch (e) {
      stat.error = e instanceof Error ? e.message : String(e);
      out.failedSources++;
      const wait = backoffMinutes(e, s.consecutive_failures);
      const until = wait ? new Date(now.getTime() + Math.max(wait, minGap) * 60_000).toISOString() : null;
      if (until) stat.waitingUntil = until;
      await db.query(`UPDATE sources SET consecutive_failures = consecutive_failures + 1, next_poll_after = $2 WHERE id = $1`, [s.id, until]);
      log.warn("ingest.source_failed", { source: s.name, error: stat.error });
    }
    out.bySource[s.name] = stat;
    out.fetched += stat.fetched;
    out.inserted += stat.inserted;
    out.duplicates += stat.duplicates;
  }
  return out;
}
