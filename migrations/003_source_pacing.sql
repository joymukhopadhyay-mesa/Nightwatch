-- ADDITION: per-source pacing. A source is not polled again before next_poll_after: set after a rate-limit reply
-- (HTTP 429/503, honouring Retry-After) and, for slow aggregators, after every poll. See A-PACING in ASSUMPTIONS.md.
ALTER TABLE sources ADD COLUMN IF NOT EXISTS next_poll_after timestamptz;
