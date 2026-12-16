# Setup: from zero keys to the first paper trade

Nothing here is required to *run* Nightwatch. With no environment variables it runs entirely on deterministic fakes (see README).
This guide connects the real services, one at a time. Every variable is listed in [`.env.example`](.env.example), with placeholders only.

Locally, put values in `.env.local`. On Vercel, add them under **Project → Settings → Environment Variables** (Production), then redeploy.

**Never commit a real value.** `npm run secret-scan` checks the tree and every commit, and a pre-commit hook runs it on staged changes.

A missing key never crashes the app. The feature it powers degrades, and a banner says so. The one exception is INV-1: a non-paper `ALPACA_BASE_URL` makes the process refuse to start.

---

## Shortest path to the first live paper trade

1. Create a **Neon** project and set `DATABASE_URL`. Then run `npm run migrate` and `npm run seed`. (Reference data only. Never use `--demo` here.)
2. Create an **Alpaca paper** account and set `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY`. Leave `ALPACA_BASE_URL` at the paper host.
3. Create a **Gemini** key and set `GEMINI_API_KEY`.
4. Set `USE_FAKES=false`, and `CRON_SECRET`, `ADMIN_TOKEN` and `OPS_TOKEN` (`openssl rand -hex 32` each). Deploy to Vercel.
5. Point a scheduler at the 10 job URLs (section 5). Optionally start with `DRY_RUN=true` for one cycle, then set it to `false`.
6. Watch `/ops?token=…`. The first `trade-cycle` after 09:35 ET with an actionable story submits a bracket order. It appears in the decision stream with its full story.

Resend (section 4) is needed for the evening report and email directives. It is not needed for trading.

---

## 1. Database: Neon (`DATABASE_URL`)

- **Get it:** neon.tech → New project → copy the **pooled** connection string. It looks like `postgresql://…-pooler.…neon.tech/neondb?sslmode=require`.
- **Set:** `DATABASE_URL`.
- **Initialise:**
  ```bash
  npm run migrate        # applies migrations/*.sql (idempotent)
  npm run seed           # sources + trust priors, NYSE calendar, pricing, families, policy v1
  ```
  `npm run seed -- --demo` loads the fictional demo week instead. It refuses to run on a database that already has policies, so it can never be mixed into a live pilot.
- **Verify:** `/api/health` reports `"db": { "ok": true, "detail": "neon" }`.
- **Without it:** an in-memory PGlite is created and seeded on every boot. Orders to a real broker are disabled (ADR-007: no broker side effects without a durable system of record).

## 2. Broker: Alpaca paper (`ALPACA_KEY_ID`, `ALPACA_SECRET_KEY`)

- **Get it:** app.alpaca.markets → switch to **Paper Trading** → *API Keys* → Generate. The paper account starts with $100k. Reset it to `INITIAL_CAPITAL` if needed.
- **Set:**
  - `ALPACA_KEY_ID`
  - `ALPACA_SECRET_KEY`
  - `ALPACA_DATA_FEED` (optional): `iex` on the free plan (the default), or `sip`.
- **Do not change** `ALPACA_BASE_URL`. It must stay `https://paper-api.alpaca.markets`. Anything else stops the process at boot (INV-1).
- **Verify:** `/api/health` shows `broker: { ok: true, detail: "real; market open|closed" }`. `/ops` shows a fresh snapshot after the next `reconcile`.
- **Note:** IEX volume is roughly 2–3% of consolidated volume. The liquidity screen scales it by `ALPACA_VOLUME_SCALE` (default 40). See ASSUMPTIONS A-IEX.

## 3. Model: Google Gemini (`GEMINI_API_KEY`)

- **Get it:** aistudio.google.com → *Get API key*.
- **Set:**
  - `GEMINI_API_KEY`
  - `GEMINI_MODEL_FAST` (optional, default `gemini-3.8-flash`): used for classification.
  - `GEMINI_MODEL_STRONG` (optional, default `gemini-3.8-flash`): used for email and reports.
  - The 2.5 models are no longer available to new keys (they return 404). Price new models in `model_pricing`; an unpriced model is costed at the strong-model rate.
- **Verify:** after `news-poll` and `analyse`, `/ops` shows "Classified" entries, and the cost panel shows non-zero model spend.
- **If the key is wrong:** news is still collected. Items wait as `NEW`, and the `health` job raises "News classification: N items waiting…", which appears at the top of `/ops`. Nothing trades.

## 4. Email: Resend (`RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `SYSTEM_EMAIL_ADDRESS`)

- **Outbound:** resend.com → *API Keys* → create a key with sending access. Set `RESEND_API_KEY`.
- **Inbound address:** Resend → *Receiving*. Use the provided `…@<id>.resend.app` address, or a domain you verify. Set `SYSTEM_EMAIL_ADDRESS` to it.
- **Webhook:** Resend → *Webhooks* → add `https://<your-app>/api/webhooks/resend`, with the events `email.received` plus the delivery events. Copy the signing secret (`whsec_…`) into `RESEND_WEBHOOK_SECRET`.
  - The signature is verified on the raw body before anything is parsed.
  - The webhook carries metadata only. The body is fetched by `email_id`.
  - `inbound-poll` is the backstop if a webhook is missed.
  - **The webhook is optional.** Resend's free plan allows one webhook per account. Without it, `inbound-poll` alone picks up directives (within its cadence) and only outbound delivery statuses are lost.
  - Every inbound webhook on a Resend account sees every received message. Nightwatch acts only on mail addressed to `SYSTEM_EMAIL_ADDRESS` and ignores the rest without storing it.
- **Who may instruct the system:**
  - `DIRECTIVE_SENDER_ALLOWLIST`: comma-separated addresses. Anyone else is stored, flagged and never answered.
  - `REPORT_RECIPIENT`: where the evening report goes.
- **Verify:** send "What is the largest holding?" from an allowlisted address. A reply arrives, and `/ops` → *Instructions received* shows it as *Answered*.

## 5. Scheduler

Every job is `GET` or `POST https://<your-app>/api/cron/<job>` with the header `Authorization: Bearer <CRON_SECRET>`. The token is accepted only in the header, never in the URL, because URLs end up in access logs.

The responses behave like this:

- The response is always 200 with a JSON status, so a scheduler never retries on its own. Retries are the system's decision.
- An overlapping run returns `SKIPPED_LOCKED`.
- A run on a closed-market day returns `SKIPPED_MARKET_CLOSED`, using the exchange calendar, so weekends and holidays need no scheduler logic.

| Job | Cadence (IST) | Cadence (ET, December) |
|---|---|---|
| `news-poll` | every 10 min, 18:30–03:00 | every 10 min, 08:00–16:30 |
| `analyse` | every 10 min, offset +2 min | same |
| `premarket` | 19:00 | 08:30 |
| `daily-report` | 19:15 | 08:45 (reports the previous session) |
| `trade-cycle` | every 15 min, 20:05–02:00 | every 15 min, 09:35–15:30 |
| `exit-sweep` | 02:15, plus every 15 min while open | 15:45, plus every 15 min |
| `reconcile` | every 15 min, plus 02:45 | every 15 min, plus 16:15 |
| `inbound-poll` | every 7 min | every 7 min (:00, :07, … :56) |
| `health` | every 5 min, 18:30–03:30 | every 5 min, 08:00–17:55 |
| `link-check` | hourly, 18:30–03:30 | hourly, 08:07–17:07 |

The primary scheduler is cron-job.org: create one job per row, add the header, and set the timezone to America/New_York (the live pilot uses New York time, so the table's ET column applies and US daylight-saving changes need no edits). Jobs that run around the clock are kept to market hours where possible, so a free Neon database can suspend overnight. Optionally run a second, independent scheduler (for example, GitHub Actions) against the same URLs. The advisory lock and idempotency make double-firing harmless.

**Verify:** `/ops` → *Scheduled jobs* lists each job with a recent run. `/api/health` → `scheduler.ok` is true.

## 6. Tokens and switches

| Variable | Purpose | If unset |
|---|---|---|
| `USE_FAKES` | `true` = every port is simulated. Set `false` to use the real adapters you configured. | `true` |
| `DRY_RUN` | Full pipeline, but order submission is recorded as `SIMULATED` | `false` |
| `CRON_SECRET` | Bearer token for `/api/cron/*` | Open **only** in fake mode. With `USE_FAKES=false`, jobs are refused. |
| `ADMIN_TOKEN` | `/api/admin/kill-switch` and `/api/admin/flatten` | Admin endpoints always refuse |
| `OPS_TOKEN` | Gates `/ops` and the ops read APIs (`/ops?token=…`) | `/ops` is open in fake mode and closed otherwise |
| `PUBLIC_OPS_LINK` | `true` = the home page links to `/ops` with the token embedded (for demos) | `false` |
| `DAILY_COST_BUDGET_USD` | The dashed budget line on the cost chart | `2` |
| `PILOT_START_DATE`, `PILOT_END_DATE`, `INITIAL_CAPITAL`, `FAMILY_COUNT` | Pilot parameters | 2026-12-14, 2026-12-18, 100000, 14 |
| `PUBLIC_BASE_URL` | Absolute links in emails | relative links |
| `EDGAR_USER_AGENT` | SEC EDGAR requires a contact in the User-Agent | a generic agent (set this before going live) |
| `FAKE_NOW`, `FAKE_MARKET` | Demo clock and market state (fake mode only) | Fri 18 Dec 11:40 ET, `auto` |

**Emergency controls (operator):**

```bash
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "https://<app>/api/admin/kill-switch" -d '{"enabled":false,"reason":"…"}'
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "https://<app>/api/admin/flatten"
```

## 7. Final checks before the first live session

```bash
npm run typecheck && npm test
npm run secret-scan
npm run smoke -- https://<your-app>     # every route 200, disclaimer present, unknown family token 404, cron auth enforced
```

To check INV-1 once, set `ALPACA_BASE_URL=https://api.alpaca.markets` locally and run `npm run dev`. The process logs `boot.refused` and exits. `tests/unit/inv1.test.ts` asserts the same thing on every test run.

After the pilot, rotate the Alpaca key pair, because it will have been shared with assessors.
