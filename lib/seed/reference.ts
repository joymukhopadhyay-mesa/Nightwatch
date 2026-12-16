/** Reference data: sources + priors, assets, calendar, pricing, families, baseline policy, system state. */
import { createHash, randomBytes } from "node:crypto";
import { buildNyseCalendar } from "@/lib/broker/calendar";
import type { Queryable } from "@/lib/db/client";
import { DEFAULT_POLICY } from "@/lib/policy/schema";
import { priorFor } from "@/lib/trust/beta";
import { UNIVERSE } from "@/lib/seed/universe";

export const SOURCES = [
  { name: "SEC EDGAR", kind: "REGULATORY", tier: "REGULATORY", publisher_key: "sec", endpoint: "edgar:https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&company=&dateb=&owner=include&start=0&count=100&output=atom", notes: "Primary, legally binding disclosure. 8-K items 2.02 / 5.02 / 1.01 are the highest-signal free items." },
  { name: "Benzinga (Alpaca)", kind: "WIRE", tier: "PRIMARY_WIRE", publisher_key: "benzinga", endpoint: "alpaca:news", notes: "Symbol-tagged at source; same keys as trading; ~130+ items/day." },
  { name: "GlobeNewswire", kind: "WIRE", tier: "PRIMARY_WIRE", publisher_key: "globenewswire", endpoint: "rss:https://www.globenewswire.com/RssFeed/orgclass/1/feedTitle/GlobeNewswire%20-%20News%20about%20Public%20Companies", notes: "First-party company announcements, usually ahead of media rewrites." },
  { name: "PR Newswire", kind: "WIRE", tier: "PRIMARY_WIRE", publisher_key: "prnewswire", endpoint: "rss:https://www.prnewswire.com/rss/news-releases-list.rss", notes: "First-party company announcements." },
  { name: "Financial media", kind: "MEDIA", tier: "MEDIA", publisher_key: "media", endpoint: "rss:https://feeds.content.dowjones.io/public/rss/mw_topstories", notes: "Context and interpretation; slower and sometimes directionally wrong -- a realistic spread for the trust model." },
  { name: "Roundup aggregator", kind: "AGGREGATOR", tier: "AGGREGATOR", publisher_key: "aggregator", endpoint: "rss:https://feeds.finance.yahoo.com/rss/2.0/headline?s=%5EGSPC&region=US&lang=en-US", notes: "High volume, mixed quality. Deliberately included as the population most likely to be demoted." },
  { name: "Google News", kind: "AGGREGATOR", tier: "AGGREGATOR", publisher_key: "googlenews", endpoint: "rss:https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en", notes: "Headline-only aggregator of major outlets (FT, Reuters, CNBC, MarketWatch). Mostly market-wide stories; heavy overlap with other sources is merged by dedupe. Starts at the aggregator prior and earns trust only through outcomes." },
  { name: "Macro calendar", kind: "MACRO", tier: "SCHEDULED", publisher_key: "macro", endpoint: "static:macro", notes: "Distinguishes market-wide moves from company news on release days." },
] as const;

export const FAMILY_NAMES = [
  "Raman", "Iyer", "Subramaniam", "Krishnan", "Natarajan", "Venkatesh", "Balasubramanian",
  "Sundaram", "Rajagopal", "Chandrasekar", "Mehta", "Pillai", "Narayanan", "Desai",
];

/** Deterministic demo tokens so the landing page can link the representative family in demo mode. */
export function demoFamilyToken(i: number): string {
  return createHash("sha256").update(`nightwatch-demo-family-${i}`).digest("hex").slice(0, 24);
}

export const PRICING = {
  models: [
    { model: "gemini-2.5-flash", input: 0.3, output: 2.5 },
    { model: "gemini-2.5-pro", input: 1.25, output: 10 },
    // Google AI Studio paid tier, standard, through 2026-12-31 (rises to 1.50 / 7.50 on 2027-01-01).
    { model: "gemini-3.8-flash", input: 0.75, output: 3.75 },
    { model: "fake-flash-deterministic", input: 0, output: 0 },
    { model: "fake-strong-deterministic", input: 0, output: 0 },
  ],
  services: [
    { service: "RESEND", unit_type: "email", price: 0 }, // within the free allowance (100/day)
    { service: "VERCEL", unit_type: "invocation", price: 0 }, // within the Hobby allowance
    { service: "NEON", unit_type: "compute_hour", price: 0 }, // within the free tier
    { service: "ALPACA", unit_type: "api_call", price: 0 },
    { service: "SCHEDULER", unit_type: "trigger", price: 0 },
  ],
};

export async function seedReference(db: Queryable, opts: { demo: boolean; pilotStart: string; pilotEnd: string; initialCapital: number; familyCount: number }): Promise<void> {
  for (const s of SOURCES) {
    const p = priorFor(s.tier);
    const rows = await db.query<{ id: number }>(
      `INSERT INTO sources (name, publisher_key, kind, tier, endpoint, notes) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (name) DO UPDATE SET endpoint = EXCLUDED.endpoint RETURNING id`,
      [s.name, s.publisher_key, s.kind, s.tier, s.endpoint, s.notes],
    );
    await db.query(`INSERT INTO source_reliability (source_id, alpha, beta, alpha_prior, beta_prior) VALUES ($1,$2,$3,$2,$3) ON CONFLICT DO NOTHING`, [rows[0]!.id, p.alpha, p.beta]);
  }
  if (opts.demo) {
    for (const a of UNIVERSE) {
      await db.query(
        `INSERT INTO assets (symbol, name, exchange, sector, tradable, is_etf, leveraged_or_inverse, avg_volume_20d, last_price) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (symbol) DO NOTHING`,
        [a.symbol, a.name, a.exchange, a.sector, a.tradable !== false && !a.otc, !!a.isEtf, !!a.leveraged, a.avgVolume, a.price],
      );
    }
  }
  for (const s of buildNyseCalendar("2026-12-01", "2027-03-31")) {
    await db.query(`INSERT INTO market_calendar (session_date, open_at, close_at, is_early_close) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [s.date, s.openAt, s.closeAt, s.isEarlyClose]);
  }
  for (const m of PRICING.models) await db.query(`INSERT INTO model_pricing (model, input_per_mtok_usd, output_per_mtok_usd) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [m.model, m.input, m.output]);
  for (const s of PRICING.services) await db.query(`INSERT INTO service_pricing (service, unit_type, unit_price_usd) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [s.service, s.unit_type, s.price]);

  const existing = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM families`);
  if (!existing[0]?.n) {
    const share = opts.initialCapital / opts.familyCount;
    for (let i = 1; i <= opts.familyCount; i++) {
      const token = opts.demo ? demoFamilyToken(i) : randomBytes(18).toString("base64url");
      await db.query(`INSERT INTO families (name, units, initial_capital, access_token) VALUES ($1, 1, $2, $3)`, [`The ${FAMILY_NAMES[(i - 1) % FAMILY_NAMES.length]} family`, Math.round(share * 100) / 100, token]);
    }
  }

  const hasPolicy = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM policies`);
  if (!hasPolicy[0]?.n && !opts.demo) {
    await db.query(`INSERT INTO policies (version, params, effective_from, active, change_summary) VALUES (1, $1, now(), true, 'Committee baseline (PRD Appendix C).')`, [JSON.stringify(DEFAULT_POLICY)]);
  }
  const state: [string, unknown][] = [
    ["trading_enabled", true],
    ["entries_halted_until", null],
    ["degraded", false],
    ["pilot_start_date", opts.pilotStart],
    ["pilot_end_date", opts.pilotEnd],
    ["kill_switch_reason", null],
  ];
  for (const [k, v] of state) await db.query(`INSERT INTO system_state (key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [k, JSON.stringify(v)]);
}
