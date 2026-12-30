-- Optional follow-on to 003. Apply as the same isolated migration owner.
-- This creates no principal, coordinator, session or clearance.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
ALTER TABLE enrollment.host DROP CONSTRAINT host_role_name_check;
ALTER TABLE enrollment.host ADD CHECK(role_name IN ('observer','worker','coordinator'));
-- The managed_session policy remains worker/observer only for ac_enroll.
-- A dedicated coordinator must have an independently authorized identity.

-- An owner can authorize a replacement only after revocation. A completed
-- approval remains historical evidence and never un-revokes a session.
CREATE TABLE enrollment.recovery (
  workspace_id text, previous_session_id text, operation_id text,
  token_hash text NOT NULL CHECK(token_hash ~ '^[0-9a-f]{64}$'),
  authority_epoch text NOT NULL, evidence_id text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL,
  PRIMARY KEY(workspace_id,previous_session_id,operation_id),
  FOREIGN KEY(workspace_id,previous_session_id) REFERENCES enrollment.receipt(workspace_id,session_id),
  CHECK(valid_until>approved_at AND valid_until<=approved_at+interval '5 minutes')
);
CREATE FUNCTION enrollment.require_revoked() RETURNS trigger LANGUAGE plpgsql
SET search_path=commons,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM FROM workspace_clock WHERE workspace_id=NEW.workspace_id FOR UPDATE;
  IF NOT FOUND OR NEW.approved_at>clock_timestamp() OR NEW.valid_until<=clock_timestamp()
    OR NOT EXISTS (
      SELECT FROM session_grant s JOIN enrollment.receipt c USING(workspace_id,session_id,actor_id)
      WHERE s.workspace_id=NEW.workspace_id AND s.session_id=NEW.previous_session_id AND s.revoked
        AND s.token_hash<>NEW.token_hash AND NOT EXISTS (
          SELECT FROM enrollment.receipt n WHERE n.host_id=c.host_id AND n.actor_id=c.actor_id
            AND n.operation_id=NEW.operation_id))
  THEN RAISE EXCEPTION 'recovery not approved' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER require_revoked BEFORE INSERT ON enrollment.recovery
  FOR EACH ROW EXECUTE FUNCTION enrollment.require_revoked();
GRANT SELECT ON enrollment.recovery TO ac_enroll;

-- Only independent, scoped evidence can authorize settlement. Neither
-- enrollment nor the API can manufacture or update this evidence.
CREATE TABLE commons.execution_clearance (
  workspace_id text, evidence_id text, attempt_id text NOT NULL, task_version bigint NOT NULL,
  fence bigint NOT NULL, resource_id text NOT NULL, observed_at timestamptz NOT NULL,
  safe_to_retire boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace_id,evidence_id),
  FOREIGN KEY(workspace_id,attempt_id) REFERENCES execution
);
ALTER TABLE commons.execution_clearance ENABLE ROW LEVEL SECURITY;
ALTER TABLE commons.execution_clearance FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON commons.execution_clearance
  USING(workspace_id=nullif(current_setting('app.workspace_id',true),''))
  WITH CHECK(workspace_id=nullif(current_setting('app.workspace_id',true),''));
GRANT SELECT ON commons.execution_clearance TO ac_api;
COMMIT;
