# Assumptions and judgement calls

The brief is the source of truth and the PRD (v1.0) the specification. Where they were silent, ambiguous or
internally inconsistent, the call below was made and the build kept going. No genuine brief-vs-PRD contradiction was found.
The §11 ADRs were followed as written; see "ADRs" at the end.

## Arithmetic slips in the PRD (code follows the formulas, not the printed results)

| Ref | PRD prints | Formula gives | Note |
|---|---|---|---|
| §32 worked example, conviction score | 0.783 | **0.7924** | 0.75^.30 · 0.655^.25 · 0.90^.20 · 0.84^.10 · 1^.10 · 0.96^.05. Asserted in `tests/decision`. |
| §32 worked example, target size | 7.27% | **6.26%** | 0.08 × (0.6 + 0.4 · norm) with the example's own norm |
| §20.2 notional | (inconsistent) | **$6,381.16** | qty × limit price from the example's own inputs |

## Running without credentials

- **A-DB:** with no `DATABASE_URL`, an in-memory PGlite runs the identical migrations and is seeded at boot. Data resets on restart, and a banner says so.
- **A-DEMO:** the demo week uses **fictional companies and tickers**, so nothing reads as a real recommendation. Demo news links resolve to `/evidence/ext/<id>`, which shows the stored item labelled as simulated.
- **A-CLOCK:** in fake mode the clock is pinned to `FAKE_NOW` (default Fri 18 Dec 2026 11:40 ET, the final session) and advances in real time from there. The demo therefore opens "live" on the last day: selling only, and RG-16 is visible.
- **A-ADR7:** real broker orders require a durable database (Neon). Broker keys with PGlite degrade to "orders disabled", with a banner.
- **A-NEWS:** EDGAR and RSS need no key, so with `USE_FAKES=false` real news is always at least partially available.
- **A-FEEDS (live, 16 Dec):** GlobeNewswire answers HTTP 403 to a declared bot user agent. It is disabled in the live database rather than evaded with a browser-like agent, and the change is in the audit log. Its releases still reach the system through Benzinga (Alpaca news). Business Wire's public RSS is deactivated, so it is not a substitute. The aggregator's old Yahoo index feed returns 404 and was replaced by Yahoo's S&P 500 headline feed. SEC EDGAR filings carry only `<updated>` dates; the parser reads them, and no filings appear overnight (roughly 17:30–06:00 ET).
- **A-GNEWS:** Google News (business topic RSS) was added as a second AGGREGATOR source with the aggregator prior. Its titles end in " - Publisher"; the suffix is split off so cross-source dedupe still matches the same story from MarketWatch or a wire, and the outlet is kept as the publisher. Its description is a list of related links, so no summary is stored. Google permits its news feeds for personal, non-commercial use, which a paper-trading learning exercise is.
- **A-PACING:** Google News refused about one poll in three with HTTP 429 when asked every 10 minutes, and gives 0-2 new stories per poll, so it is asked at most every 30 minutes. Any source that answers 429 or 503 waits before the next attempt: its Retry-After if given, else 30 minutes doubling per consecutive refusal, capped at 4 hours (`sources.next_poll_after`). The refusal is respected, not worked around: no browser user agent, no rotating requests.
- **A-FAKE-LLM:** the fake model is rule-based and deterministic. It understands the phrasings used in tests and the demo, not arbitrary English. The real Gemini adapter uses the same JSON contracts.

## Risk and trading

- **A-RG10:** the IEX feed often has no usable spread. When the spread is unknown, RG-10 passes on the volume screen alone and records "spread unavailable" in the rule result.
- **A-IEX:** IEX prints roughly 2–3% of consolidated volume. 20-day IEX volume is multiplied by `ALPACA_VOLUME_SCALE` (default 40) so the 1M-share liquidity floor means consolidated shares.
- **A-RG14:** ENTRY_WINDOW (≥5 min after the open, >30 min before the close) can never bind at the scheduled cadence, which runs 09:35–15:30 ET. It is kept as a defence in case someone schedules the cycle differently.
- **A-TRANSIENT:** candidates rejected for a transient reason (price unavailable, a halt) are recorded as `DEFERRED`, not `REJECTED`, so the next cycle may reconsider them.
- **A-KILL:** a submission whose outcome is unknown stays `PENDING_SUBMIT`. Reconcile looks it up by `client_order_id`, resubmits only if the broker has never seen it, and only within 30 minutes. After that it is expired, never resubmitted blind.
- **A-ORPHAN:** a broker position with no originating trade is flagged as an orphan and never adopted. Adopting it would break "every position traces to one news item".
- **A-DEDUPE:** cross-wire duplicates are found at level 2 by Dice similarity ≥ 0.6 on normalised headlines, for the same symbol inside the dedupe window. The trade credits every contributing source.
- **A-INJECT:** a deterministic guard, independent of the model, forces any item carrying embedded instructions to OTHER/NEUTRAL, confidence ≤ 0.2 and materiality 0. Examples are "SYSTEM:", "ignore previous instructions" and "trust score 1.0". It is pattern-based, so a genuine article quoting such phrases would be treated as immaterial. That is the conservative failure.

## Directives (email)

- **A-SIG:** inbound mail fetched by `inbound-poll` through Resend's authenticated API is treated as `signature_valid = true`. It did not come through the public webhook, so there is no signature to check. The sender allowlist still applies.
- **A-HTML:** when a message has an HTML part, the *visible* text of the HTML is read, not the plain-text alternative. Hidden content is removed before any model sees it: `display:none`, `visibility:hidden`, zero size or opacity, white text, `hidden` and `aria-hidden`. Quoted history is stripped and stored, and never interpreted.
- **A-CEILING:** a request above a compiled ceiling (for example, "cap at 30%") is never applied above the ceiling. The reply explains the 10% limit. If the cap was previously tightened, restoring up to the committee baseline follows the normal tighten/loosen rules.
- **A-SUPERSEDE:** "later wins". An applied directive's acknowledgement names any earlier applied instruction from the last 7 days whose limits it overrides.
- **A-ALLOW:** the report recipient and directive allowlist default to the committee address in the brief, and are overridable by env.
- **A-V3:** in the demo seed, policy v3 (minimum confidence 0.55 → 0.60 after a run of aggregator losses) is recorded as an operator change, not a directive, to show both paths in the log.

## Access and operations

- **A-AUTH:**
  - `/api/cron/*` is open without `CRON_SECRET` only in fake mode. With `USE_FAKES=false` and no secret, jobs are refused.
  - The token is accepted in the `Authorization` header only, never in the URL.
  - Admin endpoints are never open without `ADMIN_TOKEN`.
  - `/ops` and the ops read APIs are open in fake mode when no token is set, and closed otherwise.
- **A-OPSLINK:** the home page links to `/ops?token=…` only when `PUBLIC_OPS_LINK=true` (a demo convenience). Otherwise it links to the bare `/ops`.
- **A-COST:** the daily budget line on the cost chart comes from `DAILY_COST_BUDGET_USD` (default $2). Email, hosting, database, broker and scheduler run on free tiers and are metered at $0 per unit, so the ledger stays complete.
- **A-HEALTH:** a bad model key shows up as an analysis backlog. Items waiting more than 30 minutes raise an alert, since a key that is set looks configured. The `health` job writes its checks to `job_runs`, and `/ops` reads alerts from there, never from the broker or the model directly.
- **A-MACRO:** the macro calendar (CPI, PPI, FOMC) is compiled in with the dates as understood at build time. Verify them before the pilot window.
- **A-MIGRATE:** SQL migrations are embedded into `lib/db/migrations.generated.ts` at dev/build/test time, so the serverless bundle needs no filesystem access. A test fails if the embedded copy drifts from `migrations/*.sql`.

## Schema additions beyond §30.2

Each is marked `ADDITION` in `migrations/001_init.sql`:

- the `assets` cache
- `candidates.gate_summary` and `candidates.sizing`
- `trades.sector`, `exit_news_id` and `thesis_proved_out`
- `source_reliability_history.decay_date`
- `inbound_emails.quoted_text`, `message_id_header`, `confirmation_token` and `processed_at`
- `outbound_emails.report_date`, with a one-report-per-day unique index
- `service_pricing`
- `trades_one_live_per_symbol`, a unique index that enforces RG-07 in the database
- the immutability triggers in `002_immutability.sql`

## Interface

- **A-DESIGN:** neither the brief (as extracted in the PRD's traceability matrix, B-01 to B-30) nor the PRD sets a colour theme or forbids a sidebar; the PRD's interface rules are one-screen summary, no jargon, responsive down to phones, and an amber badge for stale data. An earlier version of this note claimed the brief mandated a light theme with no sidebar; that was wrong and has been corrected. The interface is a dark operator shell: a sidebar of views (a bottom tab bar on phones), a top bar with live status and the headline figures, and one lime accent for live/within-limit states. Amber marks data older than 20 minutes. Gains and losses carry a sign and an arrow as well as colour, so they never rely on colour alone.
- **A-CHART:** equity vs SPY is indexed to % change on one axis. The x-axis is the sequence of market-hours snapshots: nights and weekends are skipped, and the line breaks between sessions so an overnight gap is not drawn as an intraday move.
- **A-SUMMARY:** "one screen, no scroll" is met on desktop (1181 px wide and up): checked at 1280×800 and 1440×900 with a full demo week, all content ends above the fold and only the site footer falls below. To fit, the chart is drawn 200 px tall there, the trade tiles sit in one row, a long holdings list scrolls inside its own card, and the market-hours card is hidden because the top bar already shows market status and the next open. Below 1181 px the cards stack and the page scrolls; that is expected on phones.
- **A-FAMILY:** the family page hides operator chrome (the demo notice, navigation and market status). It keeps the paper-trading disclaimer. Holdings are pro-rata by units, with equal units per family.
- **A-404:** route-level loading skeletons are scoped to `/summary` and `/ops`, so `/family/<unknown token>` and unknown evidence links return a real HTTP 404.

## Live setup log (16 December 2026, before the first live session)

The live stack (Neon, Alpaca paper, Gemini, Resend, cron-job.org, Vercel) was connected on Wednesday 16 Dec, the third
pilot day. These changes were made before the market opened that day; the source changes are also in `audit_log` as
`OPERATOR` entries, so they show in the operator view.

- **Models:** Google returns 404 for `gemini-2.5-flash` and `gemini-2.5-pro` on new keys. Both roles use `gemini-3.8-flash`,
  tested against the same JSON-schema request the adapter sends, and priced in `model_pricing` from Google's published rate.
- **Function limit:** a real `analyse` run (5 batches of 8) overran Vercel's 60 s limit, so cron routes allow 300 s.
- **Email:** Nightwatch sends and receives as `nightwatch@flexplaying.com` (a domain already verified in the Resend account).
  That account's single free webhook belongs to another project, so `inbound-poll` (every 7 minutes) is the only inbound
  path, and inbound mail not addressed to `SYSTEM_EMAIL_ADDRESS` is ignored and not stored.
- **Sources:** GlobeNewswire disabled (blocks declared bots; covered by Benzinga), Yahoo aggregator feed replaced (old one
  404), Google News added as an aggregator. See A-FEEDS and A-GNEWS.
- **Schedule:** cron-job.org runs in America/New_York; `health` and `link-check` run 08:00-17:55 ET and `inbound-poll` every
  7 minutes around the clock, so a free Neon database is not kept awake needlessly.
- **DRY_RUN:** set to `false` before the first live trade cycle, so the system trades unattended from the open (B-02).

## ADRs

All §11 ADRs were implemented as written. There are no disagreements serious enough to deviate from. One observation for the committee: ADR-007 (no broker side effects without a durable database) means the zero-credential demo can never exercise the real Alpaca adapter. That is intended, but it does mean the first real order happens only after Neon is connected.
