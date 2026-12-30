-- The project revision fences ledger work. A principal's installation
-- grant revision is separate, and belongs to that principal's receipt.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
ALTER TABLE enrollment.repository ADD COLUMN project_revision bigint;
-- 003 created the project with the first issuer's revision. Preserve it
-- exactly, even if an operator has since fenced off that project.
UPDATE enrollment.repository r SET project_revision=c.grant_revision
  FROM enrollment.receipt c WHERE c.binding_id=r.binding_id AND c.created_workspace;
ALTER TABLE enrollment.repository ALTER COLUMN project_revision SET NOT NULL;
ALTER TABLE enrollment.repository ALTER COLUMN project_revision SET DEFAULT 1;
ALTER TABLE enrollment.repository ADD CHECK(project_revision>0);

-- Only the trusted host synchronization writer can advance an epoch. No
-- privilege to change epoch or restore denied access is given to ac_enroll.
CREATE FUNCTION enrollment.sync_epoch() RETURNS trigger LANGUAGE plpgsql
SET search_path=commons,pg_catalog,pg_temp AS $$
BEGIN
  IF NEW.authority_epoch !~ '^[1-9][0-9]{0,18}$'
    OR NEW.authority_epoch::numeric < OLD.authority_epoch::numeric
    OR NEW.grant_revision < OLD.grant_revision
    OR (NEW.host_id,NEW.actor_id,NEW.consumer_id,NEW.github_user_id,NEW.role_name,
        NEW.tenant_id,NEW.provider_instance_id,NEW.registration_id,NEW.installation_id,NEW.account_id)
       IS DISTINCT FROM
       (OLD.host_id,OLD.actor_id,OLD.consumer_id,OLD.github_user_id,OLD.role_name,
        OLD.tenant_id,OLD.provider_instance_id,OLD.registration_id,OLD.installation_id,OLD.account_id)
  THEN RAISE EXCEPTION 'installation principal or revision mismatch' USING ERRCODE='23514'; END IF;
  IF NEW.authority_epoch<>OLD.authority_epoch THEN
    UPDATE enrollment.authorization SET authority_epoch=NEW.authority_epoch
      WHERE host_id=OLD.host_id AND actor_id=OLD.actor_id AND allowed
        AND authority_epoch=OLD.authority_epoch;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sync_epoch BEFORE UPDATE ON enrollment.host
  FOR EACH ROW EXECUTE FUNCTION enrollment.sync_epoch();
-- Repair already advanced hosts on 003/004. No old receipt matches the
-- newer epoch. A new session still requires a fresh verified observation.
UPDATE enrollment.authorization v SET authority_epoch=h.authority_epoch
  FROM enrollment.host h WHERE v.host_id=h.host_id AND v.actor_id=h.actor_id AND v.allowed
    AND v.authority_epoch::numeric<h.authority_epoch::numeric;

CREATE OR REPLACE VIEW commons.repository_scope WITH (security_barrier=true) AS
SELECT r.workspace_id,r.project_id,r.binding_id,r.tenant_id,r.provider_instance_id,r.repository_id,
  c.session_id,c.actor_id,c.consumer_id,c.role_name,c.grant_revision,c.policy_revision,c.authority_epoch,
  r.enabled AND h.enabled AND v.allowed AND h.expires_at>clock_timestamp()
  AND v.observed_at<=clock_timestamp() AND v.valid_until>clock_timestamp()
  AND h.tenant_id=r.tenant_id AND h.provider_instance_id=r.provider_instance_id
  AND h.registration_id=r.registration_id AND h.installation_id=r.installation_id AND h.account_id=r.account_id
  AND h.grant_revision=c.grant_revision AND h.consumer_id=c.consumer_id AND h.role_name=c.role_name AND h.policy_revision=c.policy_revision
  AND h.authority_epoch=c.authority_epoch AND v.authority_epoch=c.authority_epoch AS live,r.project_revision
FROM enrollment.repository r
LEFT JOIN enrollment.receipt c USING(binding_id,workspace_id,project_id)
LEFT JOIN enrollment.host h USING(host_id,actor_id)
LEFT JOIN enrollment.authorization v USING(binding_id,host_id,actor_id)
WHERE r.workspace_id=nullif(current_setting('app.workspace_id',true),'');
ALTER POLICY repository_grant ON commons.session_grant
USING (
  NOT EXISTS (SELECT FROM commons.repository_scope r WHERE r.workspace_id=session_grant.workspace_id)
  OR EXISTS (
    SELECT FROM commons.repository_scope r JOIN commons.project p USING(workspace_id,project_id)
    WHERE r.workspace_id=session_grant.workspace_id AND r.project_id=session_grant.project_id
      AND r.session_id=session_grant.session_id AND r.actor_id=session_grant.actor_id
      AND r.role_name=session_grant.role_name AND r.consumer_id=session_grant.consumer_id
      AND r.project_revision=p.grant_revision AND r.policy_revision=p.policy_revision AND r.live
  )
);
COMMIT;
