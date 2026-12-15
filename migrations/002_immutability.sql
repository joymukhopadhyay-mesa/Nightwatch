-- NFR-AUD-2: policy versions, trust history and the audit log are append-only.
-- Enforced in the database so that no application code path (or bug) can rewrite history.

CREATE OR REPLACE FUNCTION nw_forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only (NFR-AUD-2)', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

-- policies: the only permitted UPDATE is flipping the `active` flag during transactional activation (§26.3).
CREATE OR REPLACE FUNCTION nw_policies_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'policies are immutable (ADR-010)';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version
     OR NEW.params IS DISTINCT FROM OLD.params
     OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
     OR NEW.derived_from IS DISTINCT FROM OLD.derived_from
     OR NEW.change_summary IS DISTINCT FROM OLD.change_summary
     OR NEW.source_email_id IS DISTINCT FROM OLD.source_email_id THEN
    RAISE EXCEPTION 'policies are immutable except for the active flag (ADR-010)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS policies_immutable ON policies;
CREATE TRIGGER policies_immutable BEFORE UPDATE OR DELETE ON policies
  FOR EACH ROW EXECUTE FUNCTION nw_policies_guard();

DROP TRIGGER IF EXISTS srh_append_only ON source_reliability_history;
CREATE TRIGGER srh_append_only BEFORE UPDATE OR DELETE ON source_reliability_history
  FOR EACH ROW EXECUTE FUNCTION nw_forbid_mutation();

DROP TRIGGER IF EXISTS audit_append_only ON audit_log;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION nw_forbid_mutation();

DROP TRIGGER IF EXISTS risk_events_append_only ON risk_events;
CREATE TRIGGER risk_events_append_only BEFORE UPDATE OR DELETE ON risk_events
  FOR EACH ROW EXECUTE FUNCTION nw_forbid_mutation();
