-- Project Nightwatch -- schema v1 (PRD §30).
-- Every externally visible effect has a durable row written before or at the moment of the effect.
-- All timestamps are timestamptz (UTC) -- INV-11.
-- Additions beyond §30.2 are marked "ADDITION" and listed in ASSUMPTIONS.md.

-- ========== reference & configuration ==========

CREATE TABLE IF NOT EXISTS sources (
  id                   serial PRIMARY KEY,
  name                 text NOT NULL UNIQUE,
  publisher_key        text,                       -- matches the provider's source field
  kind                 text NOT NULL,              -- REGULATORY|WIRE|MEDIA|AGGREGATOR|MACRO
  tier                 text NOT NULL,              -- drives the Beta prior
  endpoint             text,
  enabled              boolean NOT NULL DEFAULT true,
  suspended_at         timestamptz,
  suspend_reason       text,
  high_water_mark      timestamptz,
  last_success_at      timestamptz,
  consecutive_failures int NOT NULL DEFAULT 0,
  notes                text,
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- ADDITION: asset metadata cache (tradability, sector, liquidity) used by RG-06/08/09/10/11.
CREATE TABLE IF NOT EXISTS assets (
  symbol               text PRIMARY KEY,
  name                 text NOT NULL,
  exchange             text NOT NULL,
  sector               text NOT NULL DEFAULT 'Unknown',
  tradable             boolean NOT NULL DEFAULT true,
  is_etf               boolean NOT NULL DEFAULT false,
  leveraged_or_inverse boolean NOT NULL DEFAULT false,
  avg_volume_20d       bigint,
  last_price           numeric(12,4),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS policies (
  version         int PRIMARY KEY,
  params          jsonb NOT NULL,
  effective_from  timestamptz NOT NULL,
  active          boolean NOT NULL DEFAULT false,
  derived_from    int REFERENCES policies(version),
  change_summary  text,
  source_email_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_policy ON policies (active) WHERE active;

-- ========== news pipeline ==========

CREATE TABLE IF NOT EXISTS news_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id         int NOT NULL REFERENCES sources(id),
  external_id       text,
  content_hash      text NOT NULL,
  headline          text NOT NULL,
  body_excerpt      text,
  url               text NOT NULL,
  publisher         text,
  published_at      timestamptz NOT NULL,
  ingested_at       timestamptz NOT NULL DEFAULT now(),
  symbols           text[] NOT NULL DEFAULT '{}',
  resolution_method text,                          -- PROVIDER|CIK|REGEX|DICTIONARY|MODEL
  resolution_conf   numeric(4,3),
  duplicate_of      uuid REFERENCES news_items(id),
  status            text NOT NULL DEFAULT 'NEW',   -- NEW|ANALYSED|DISCARDED
  discard_reason    text,
  raw               jsonb,
  run_id            uuid,
  UNIQUE (content_hash)
);
CREATE INDEX IF NOT EXISTS news_items_published_idx ON news_items (published_at DESC);
CREATE INDEX IF NOT EXISTS news_items_new_idx ON news_items (status) WHERE status = 'NEW';
CREATE INDEX IF NOT EXISTS news_items_symbols_idx ON news_items USING gin (symbols);

CREATE TABLE IF NOT EXISTS news_analysis (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  news_id                uuid NOT NULL REFERENCES news_items(id),
  event_type             text NOT NULL,
  direction              text NOT NULL,
  confidence             numeric(4,3) NOT NULL,
  magnitude_band         text NOT NULL,
  materiality            numeric(4,3),
  primary_symbol         text,
  is_company_specific    boolean,
  already_priced_in      boolean,
  rationale              text NOT NULL,
  thesis_risk            text,
  invalidation_condition text,
  model                  text NOT NULL,
  prompt_version         text NOT NULL,
  tokens_in              int,
  tokens_out             int,
  latency_ms             int,
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (news_id, prompt_version)
);

CREATE TABLE IF NOT EXISTS candidates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  news_id         uuid NOT NULL REFERENCES news_items(id),
  analysis_id     uuid REFERENCES news_analysis(id),
  symbol          text NOT NULL,
  score           numeric(6,4),
  score_breakdown jsonb,                           -- {E,C,S,F,N,L,weights,tau_effective}
  decision        text NOT NULL,                   -- TRADED|REJECTED|DEFERRED
  reject_reason   text,
  gate_summary    jsonb,                           -- ADDITION: rule results + binding constraint
  sizing          jsonb,                           -- ADDITION: sizing arithmetic for the trade story
  policy_version  int REFERENCES policies(version),
  run_id          uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS candidates_created_idx ON candidates (created_at DESC);
CREATE INDEX IF NOT EXISTS candidates_reason_idx ON candidates (decision, reject_reason);

-- ========== trading ==========

CREATE TABLE IF NOT EXISTS trades (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol                 text NOT NULL,
  side                   text NOT NULL DEFAULT 'LONG',
  status                 text NOT NULL,            -- PENDING|OPEN|CLOSING|CLOSED|REJECTED|EXPIRED
  news_id                uuid NOT NULL REFERENCES news_items(id),   -- INV-4
  analysis_id            uuid REFERENCES news_analysis(id),
  candidate_id           uuid REFERENCES candidates(id),
  source_ids             int[] NOT NULL,                            -- all contributors
  thesis                 text NOT NULL CHECK (length(btrim(thesis)) > 0),  -- INV-4
  news_url               text NOT NULL,                             -- FR-1302 link check
  invalidation_condition text,
  sector                 text,                                      -- ADDITION
  score_at_entry         numeric(6,4) NOT NULL,
  score_breakdown        jsonb NOT NULL,
  source_trust_at_entry  jsonb NOT NULL,                            -- FR-202
  policy_version         int NOT NULL REFERENCES policies(version),
  qty                    int,
  entry_order_id         uuid,
  entry_price            numeric(12,4),
  entry_at               timestamptz,
  entry_notional         numeric(14,2),
  equity_at_entry        numeric(14,2),
  take_profit_price      numeric(12,4),
  stop_loss_price        numeric(12,4),
  planned_exit_date      date NOT NULL,                             -- INV-5
  exit_order_id          uuid,
  exit_price             numeric(12,4),
  exit_at                timestamptz,
  exit_reason            text,  -- TAKE_PROFIT|STOP_LOSS|DEADLINE|THESIS_INVALIDATED|END_OF_PILOT|RISK_TRIM|DIRECTIVE|CLOSED_EXTERNALLY
  exit_news_id           uuid REFERENCES news_items(id),            -- ADDITION: triggering news for THESIS_INVALIDATED
  realised_pnl_usd       numeric(14,2),
  realised_pnl_pct       numeric(8,5),
  holding_sessions       int,
  outcome_label          text,                                      -- WIN|LOSS|FLAT|UNRESOLVED
  reward                 numeric(5,4),
  thesis_proved_out      boolean,                                   -- ADDITION: for the trade story
  run_id                 uuid,
  created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trades_status_idx ON trades (status);
CREATE INDEX IF NOT EXISTS trades_entry_idx ON trades (entry_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS trades_one_live_per_symbol ON trades (symbol)
  WHERE status IN ('PENDING','OPEN','CLOSING');                     -- RG-07 at the database level

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trade_id         uuid REFERENCES trades(id),
  client_order_id  text NOT NULL UNIQUE,                            -- INV-7
  broker_order_id  text,
  symbol           text NOT NULL,
  side             text NOT NULL CHECK (side IN ('buy','sell')),    -- no sell_short path exists
  type             text NOT NULL,
  qty              int NOT NULL CHECK (qty > 0),
  limit_price      numeric(12,4),
  order_class      text,
  status           text NOT NULL,  -- PENDING_SUBMIT|SUBMITTED|PARTIAL|FILLED|CANCELED|REJECTED|EXPIRED|SIMULATED
  filled_qty       int DEFAULT 0,
  filled_avg_price numeric(12,4),
  reject_reason    text,
  submitted_at     timestamptz,
  filled_at        timestamptz,
  raw_request      jsonb,
  raw_response     jsonb,
  policy_version   int,
  run_id           uuid,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_pending_idx ON orders (status) WHERE status = 'PENDING_SUBMIT';

CREATE TABLE IF NOT EXISTS risk_events (
  id             bigserial PRIMARY KEY,
  candidate_id   uuid REFERENCES candidates(id),
  trade_id       uuid REFERENCES trades(id),
  symbol         text,
  rule           text NOT NULL,                    -- RG-01 ... RG-17, or CIRCUIT_BREAKER_TRIPPED / RISK_TRIM / ORPHAN ...
  passed         boolean NOT NULL,
  breach         boolean NOT NULL DEFAULT false,
  computed       jsonb NOT NULL,                   -- actual values vs thresholds
  policy_version int,
  run_id         uuid,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS risk_events_created_idx ON risk_events (created_at DESC);

-- ========== source trust ==========

CREATE TABLE IF NOT EXISTS source_reliability (
  source_id    int PRIMARY KEY REFERENCES sources(id),
  alpha        numeric(10,4) NOT NULL,
  beta         numeric(10,4) NOT NULL,
  alpha_prior  numeric(10,4) NOT NULL,
  beta_prior   numeric(10,4) NOT NULL,
  score        numeric(6,4) GENERATED ALWAYS AS (alpha / (alpha + beta)) STORED,
  observations int NOT NULL DEFAULT 0,
  last_updated timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS source_reliability_history (     -- append only (NFR-AUD-2)
  id           bigserial PRIMARY KEY,
  source_id    int NOT NULL REFERENCES sources(id),
  trade_id     uuid REFERENCES trades(id),
  reward       numeric(5,4) NOT NULL,
  alpha_before numeric(10,4) NOT NULL,
  beta_before  numeric(10,4) NOT NULL,
  alpha_after  numeric(10,4) NOT NULL,
  beta_after   numeric(10,4) NOT NULL,
  score_before numeric(6,4) NOT NULL,
  score_after  numeric(6,4) NOT NULL,
  reason       text NOT NULL,                      -- TRADE_CLOSED | DAILY_DECAY | MANUAL
  decay_date   date,                               -- ADDITION: replay key for DAILY_DECAY rows
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, trade_id, reason)             -- replay safety (§12.4)
);
CREATE UNIQUE INDEX IF NOT EXISTS srh_decay_once ON source_reliability_history (source_id, decay_date)
  WHERE reason = 'DAILY_DECAY';

-- ========== portfolio state ==========

CREATE TABLE IF NOT EXISTS portfolio_snapshots (
  id                   bigserial PRIMARY KEY,
  taken_at             timestamptz NOT NULL DEFAULT now(),
  equity               numeric(14,2) NOT NULL,
  cash                 numeric(14,2) NOT NULL,
  long_market_value    numeric(14,2),
  buying_power         numeric(14,2),
  open_positions       int,
  deployed_pct         numeric(6,3),
  largest_position_pct numeric(6,3),
  day_pnl_usd          numeric(14,2),
  cum_pnl_usd          numeric(14,2),
  benchmark_spy        numeric(12,4),
  UNIQUE (taken_at)
);

CREATE TABLE IF NOT EXISTS positions_snapshot (
  id             bigserial PRIMARY KEY,
  taken_at       timestamptz NOT NULL,
  symbol         text NOT NULL,
  qty            int NOT NULL,
  avg_entry      numeric(12,4),
  market_value   numeric(14,2),
  unrealised_pnl numeric(14,2),
  pct_of_equity  numeric(6,3),
  trade_id       uuid REFERENCES trades(id)
);
CREATE INDEX IF NOT EXISTS positions_snapshot_taken_idx ON positions_snapshot (taken_at DESC);

-- ========== email, families ==========

CREATE TABLE IF NOT EXISTS inbound_emails (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_message_id    text NOT NULL UNIQUE,     -- idempotency
  from_address           text NOT NULL,
  to_address             text,
  subject                text,
  body_text              text,
  body_html              text,
  quoted_text            text,                     -- ADDITION: stripped quoted history, stored never interpreted
  message_id_header      text,                     -- ADDITION: for In-Reply-To threading
  received_at            timestamptz NOT NULL,
  signature_valid        boolean NOT NULL,
  sender_allowlisted     boolean NOT NULL,
  intent                 text,                     -- DIRECTIVE|QUESTION|INFORMATIONAL|UNKNOWN
  extracted              jsonb,
  validation_result      jsonb,
  action                 text,                     -- APPLIED|HANDSHAKE_REQUESTED|REFUSED|ANSWERED|LOGGED|IGNORED_SENDER|CLARIFY
  confirmation_token     text,                     -- ADDITION: handshake token issued for loosening beyond baseline
  applied_policy_version int REFERENCES policies(version),
  ack_email_id           uuid,
  processed_at           timestamptz,              -- ADDITION
  raw                    jsonb,
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outbound_emails (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type               text NOT NULL,                -- DAILY_REPORT|ACK|ALERT|ANSWER|PILOT_SUMMARY
  to_address         text NOT NULL,
  subject            text NOT NULL,
  body_html          text,
  body_text          text,
  in_reply_to        text,
  provider_id        text,
  delivery_status    text,
  sent_at            timestamptz,
  attempts           int NOT NULL DEFAULT 0,
  error              text,
  related_inbound_id uuid REFERENCES inbound_emails(id),
  report_date        date,                         -- ADDITION: one DAILY_REPORT per session (idempotency)
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS outbound_one_report_per_day ON outbound_emails (type, report_date)
  WHERE type IN ('DAILY_REPORT','PILOT_SUMMARY');

CREATE TABLE IF NOT EXISTS families (             -- unguessable, used in /family/[token]
  id              serial PRIMARY KEY,
  name            text NOT NULL,
  contact_email   text,
  units           numeric(10,4) NOT NULL DEFAULT 1,
  initial_capital numeric(14,2) NOT NULL,
  access_token    text NOT NULL UNIQUE
);

-- ========== operations ==========

CREATE TABLE IF NOT EXISTS cost_ledger (
  id             bigserial PRIMARY KEY,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  service        text NOT NULL,                    -- GEMINI|RESEND|VERCEL|NEON|ALPACA|SCHEDULER
  operation      text NOT NULL,
  model          text,
  units          numeric(14,4) NOT NULL,
  unit_type      text NOT NULL,
  unit_price_usd numeric(14,10) NOT NULL,          -- frozen at consumption time
  total_usd      numeric(14,8) NOT NULL,
  ref_type       text,
  ref_id         uuid,
  run_id         uuid
);
CREATE INDEX IF NOT EXISTS cost_ledger_occurred_idx ON cost_ledger (occurred_at);

CREATE TABLE IF NOT EXISTS model_pricing (
  model               text PRIMARY KEY,
  input_per_mtok_usd  numeric(10,4) NOT NULL,
  output_per_mtok_usd numeric(10,4) NOT NULL,
  effective_from      timestamptz NOT NULL DEFAULT now()
);

-- ADDITION: non-model unit prices (§27.1 names service_pricing).
CREATE TABLE IF NOT EXISTS service_pricing (
  service        text NOT NULL,
  unit_type      text NOT NULL,
  unit_price_usd numeric(14,10) NOT NULL,
  effective_from timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (service, unit_type)
);

CREATE TABLE IF NOT EXISTS job_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- this IS the run_id
  job             text NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  status          text NOT NULL,  -- RUNNING|SUCCESS|PARTIAL|FAILED|SKIPPED_LOCKED|SKIPPED_MARKET_CLOSED
  items_processed int DEFAULT 0,
  items_failed    int DEFAULT 0,
  duration_ms     int,
  error           text,
  detail          jsonb,
  policy_version  int
);
CREATE INDEX IF NOT EXISTS job_runs_job_idx ON job_runs (job, started_at DESC);

CREATE TABLE IF NOT EXISTS system_state (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (             -- append only
  id           bigserial PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor        text NOT NULL,                      -- SYSTEM|DIRECTIVE|OPERATOR
  action       text NOT NULL,
  entity_type  text,
  entity_id    text,
  before_state jsonb,
  after_state  jsonb,
  run_id       uuid
);

CREATE TABLE IF NOT EXISTS market_calendar (
  session_date   date PRIMARY KEY,
  open_at        timestamptz NOT NULL,
  close_at       timestamptz NOT NULL,
  is_early_close boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
