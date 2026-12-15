# Project Nightwatch

An autonomous, news-driven **paper-trading** system for the Anchorline Capital pilot (14–18 December 2026).
It reads company filings and wire stories through the US trading day. A language model classifies each story. Deterministic
TypeScript then decides whether to buy and how much. Every decision is written down, so anyone can see what the system is doing and why.

> Paper trading simulation. No real money. Not investment advice.

## Run it in one minute, with no keys

```bash
npm install
npm run dev        # http://localhost:3000
```

With no environment variables at all, every external service is replaced by a deterministic fake:

- broker
- news
- model
- email

An in-memory Postgres (PGlite) is migrated and seeded with a full simulated pilot week, using fictional companies. The demo clock is pinned to
Friday 18 Dec, 11:40 ET (`FAKE_NOW`), the last session of the pilot. A banner on every page says which services are simulated.

| Route | For | What it shows |
|---|---|---|
| `/` | anyone | What the system is, in four lines, plus a live status sentence and links. Always answers 200, even with an empty database. |
| `/summary` | the committee | One screen with no scrolling: portfolio value, equity vs the S&P 500, four tiles, a status sentence and "Largest holding: X%. Limit: 10%." |
| `/ops` | operators | The decision stream, trade stories, rejections by reason, risk gauges, compliance proof (§26.2), source trust with uncertainty bands, directive log, daily cost and job health. Gated by `OPS_TOKEN` when set. |
| `/family/[token]` | families | One number, three plain sentences and pro-rata holdings, with no jargon. Demo token for family 1: `e50e73e5d852f86822264cee` |

No dashboard route calls Alpaca or Gemini. Every page reads Postgres only.

## How it decides

```
news-poll ─► news_items ─► analyse (Gemini: classify only) ─► news_analysis
                                                               │
trade-cycle: preconditions ─► 6-factor score vs τ_eff ─► rank ─► size from cash ─► 17-rule risk gate
             ─► write-ahead intent (candidate + PENDING trade + PENDING_SUBMIT order) ─► bracket buy (TP +5% / SL −3%)
exit-sweep: deadline (3 trading days, exchange calendar) · thesis invalidated · final-day flatten
reconcile: settle orders/positions · resolve unknown submissions by client_order_id · snapshot · label · update trust
```

- **The model proposes; code disposes.** Gemini returns a classification and drafts prose. It never produces a quantity, a price, a limit check or a config change. All of `lib/risk`, `lib/decision` and the sizing code is pure TypeScript with no I/O.
- **Hard limits:**
  - a 10% position cap, evaluated at 9.5%
  - sizing from `account.cash`, never `buying_power`
  - no margin, no shorting (no code path exists)
  - every position closes within 3 trading days
  - no new entries on the final day
- **Every position traces to one news item and a written thesis:** a NOT NULL foreign key plus a gate rule.
- **INV-1:** if `ALPACA_BASE_URL` is anything but `https://paper-api.alpaca.markets`, the process refuses to start. The order adapter re-checks on every call.
- **Directives by email.** Tightening applies automatically and is versioned. Loosening beyond the committee baseline needs a handshake code. Forbidden requests are refused with an explanation: margin, live account, credentials, above-ceiling caps.

## Jobs

Ten authenticated HTTP endpoints, `GET|POST /api/cron/{job}`, are driven by an external scheduler. There is no Vercel Cron and no `crons` block. Each run goes through the same steps:

bearer auth → advisory lock → `job_runs` row → market check (exchange calendar) → work → close the row → release the lock

The response is always HTTP 200 with a status: `SUCCESS`, `PARTIAL`, `FAILED`, `SKIPPED_LOCKED` or `SKIPPED_MARKET_CLOSED`. The jobs are:

- `news-poll`
- `analyse`
- `premarket`
- `trade-cycle`
- `exit-sweep`
- `reconcile`
- `daily-report`
- `inbound-poll`
- `health`
- `link-check`

Cadences are in [SETUP.md](SETUP.md#5-scheduler).

## Tests

```bash
npm test            # everything (about 290 tests, about 70 s)
npm run test:risk   # risk gate + sizing with coverage
npm run typecheck
npm run secret-scan # working tree + every blob in every commit
npm run smoke -- http://localhost:3000
```

| Suite | Covers |
|---|---|
| `tests/risk`, `tests/sizing` | All 17 gate rules, exhaustively, including boundaries, the binding constraint and post-rounding re-verification. ≥90% branch coverage on `lib/risk`. |
| `tests/decision`, `tests/policy` | Scorer, pacing, trust, calendar, exits, directive validator and invariants |
| `tests/integration/e2e.test.ts` | Seeded news → scored → gated → sized → fake broker order → forced exit → P&L → trust updated → report rendered |
| `tests/integration/services.test.ts` | Directives, handshake, webhook signature, idempotency, reconciliation, outages, dedupe, kill switch |
| `tests/adversarial/corpus.test.ts` | Every row of the §33.4 injection corpus, several also run against a deliberately gullible model |
| `tests/integration/chaos.test.ts` | §33.5: killed mid-submit (before and after broker acceptance), double scheduler, bad model key, bad broker key, empty DB |
| `tests/unit/inv1.test.ts` | INV-1 host matching, adapter re-check, and the process exiting non-zero |

## Layout

```
app/                 routes (pages + /api/cron, /api/webhooks/resend, read APIs, admin)
components/          decision stream, trade story, charts, panels
lib/risk lib/decision lib/policy lib/trust   pure domain logic (no I/O)
lib/services         jobs' work: ingest, analyse, trading, lifecycle, inbound, report, ops
lib/broker lib/llm lib/email lib/sources      ports: real adapter + deterministic fake each
lib/queries          dashboard read models (Postgres only)
migrations/          SQL (embedded at build time into lib/db/migrations.generated.ts)
scripts/             migrate, seed, secret-scan, smoke-test, gen-migrations
```

See [SETUP.md](SETUP.md) to connect real services and [ASSUMPTIONS.md](ASSUMPTIONS.md) for every judgement call made during the build.
