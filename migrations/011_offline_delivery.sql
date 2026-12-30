-- Optional after 009. Independent of 007 and 010. Nothing uses it until the
-- trusted host also starts the API with the offline option. See CONTACTS.md.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
DO $preflight$
BEGIN
  IF current_schema() IS DISTINCT FROM 'commons'
    OR to_regclass('commons.live_contact') IS NULL
    OR to_regprocedure('commons.signal_critical()') IS NULL
    OR to_regclass('enrollment.contact_observation') IS NOT NULL
    OR to_regclass('commons.contact_peer') IS NOT NULL
  THEN
    RAISE EXCEPTION '011 requires 008 and 009 and a schema without offline delivery'
      USING ERRCODE='55000';
  END IF;
END
$preflight$;

-- Outbox positions a reader has passed without seeing them. Internal numbers
-- only. They share the row's scope, lifetime and row security.
ALTER TABLE event_position ADD COLUMN deferred bigint[] NOT NULL DEFAULT '{}'
  CHECK(cardinality(deferred)<=2048 AND array_position(deferred,NULL) IS NULL);

-- Owner only. The latest provider answer about an absent worker, bound to the
-- exact address, installation and revisions. It can never enable a session.
CREATE TABLE enrollment.contact_observation (
  workspace_id text, project_id text, address text, anchor_session text NOT NULL,
  binding_id text NOT NULL, authority_epoch text NOT NULL, actor_revision bigint NOT NULL,
  project_revision bigint NOT NULL, policy_revision text NOT NULL,
  observed_at timestamptz NOT NULL, valid_until timestamptz NOT NULL,
  PRIMARY KEY(workspace_id,project_id,address),
  FOREIGN KEY(workspace_id,project_id,address) REFERENCES agent_contact,
  CHECK(valid_until>observed_at AND valid_until<=observed_at+interval '60 seconds')
);
ALTER TABLE enrollment.contact_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrollment.contact_observation FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON enrollment.contact_observation USING
  (workspace_id=nullif(current_setting('app.workspace_id',true),''))
  WITH CHECK(workspace_id=nullif(current_setting('app.workspace_id',true),''));

-- An address ends for good when its membership, installation or repository is
-- withdrawn. The withdrawal itself counts through the views below as soon as
-- it commits. So one statement waits at most 250 ms for all busy workspaces
-- together, however many installations it ends, and then skips them.
-- Otherwise a worker refreshing its permission could deadlock with it, and one
-- stuck workspace could hold up the rest. Skipped texts stay unreadable and
-- expire within the hour. Giving access back waits for each workspace and
-- retires every address and text that was left.
CREATE FUNCTION enrollment.retire_contacts() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  prior text:=current_setting('app.workspace_id',true);
  patience text:=current_setting('lock_timeout');
  was jsonb:=to_jsonb(OLD);
  withdrawn boolean:=coalesce(was->>'allowed',was->>'enabled')::boolean;
  scope record;
  -- The first row of a statement sets the deadline that its other rows share.
  command text:=statement_timestamp()::text;
  shared text[]:=string_to_array(current_setting('app.retire_until',true),'|');
  until timestamptz;
BEGIN
  IF withdrawn THEN
    until:=CASE WHEN shared[1]=command THEN shared[2]::timestamptz
      ELSE clock_timestamp()+interval '250 milliseconds' END;
    PERFORM set_config('app.retire_until',command||'|'||until::text,true);
  END IF;
  FOR scope IN SELECT DISTINCT c.workspace_id AS w,c.project_id AS p FROM enrollment.receipt c
    WHERE (was->>'binding_id' IS NULL OR c.binding_id=was->>'binding_id')
      AND (was->>'host_id' IS NULL OR (c.host_id=was->>'host_id' AND c.actor_id=was->>'actor_id'))
    ORDER BY 1,2
  LOOP
    PERFORM set_config('app.workspace_id',scope.w,true);
    IF withdrawn THEN
      BEGIN
        PERFORM set_config('lock_timeout',
          greatest(1,ceil(extract(epoch FROM until-clock_timestamp())*1000))::int||'ms',true);
        PERFORM 1 FROM commons.workspace_clock WHERE workspace_id=scope.w FOR UPDATE;
        PERFORM set_config('lock_timeout',patience,true);
      EXCEPTION WHEN lock_not_available THEN
        CONTINUE;
      END;
    ELSE
      PERFORM 1 FROM commons.workspace_clock WHERE workspace_id=scope.w FOR UPDATE;
    END IF;
    WITH retired AS (
      UPDATE commons.agent_contact a SET revoked_at=clock_timestamp()
      FROM enrollment.receipt c
      WHERE a.workspace_id=scope.w AND a.project_id=scope.p AND a.revoked_at IS NULL
        AND c.workspace_id=a.workspace_id AND c.project_id=a.project_id AND c.session_id=a.anchor_session
        AND (was->>'binding_id' IS NULL OR c.binding_id=was->>'binding_id')
        AND (was->>'host_id' IS NULL OR (c.host_id=was->>'host_id' AND c.actor_id=was->>'actor_id'))
      RETURNING a.address
    )
    DELETE FROM commons.private_content b USING commons.private_message m,retired t
      WHERE b.workspace_id=scope.w AND b.project_id=scope.p AND m.workspace_id=scope.w AND m.project_id=scope.p
        AND b.message_id=m.message_id AND t.address IN (m.sender,m.recipient);
  END LOOP;
  PERFORM set_config('app.workspace_id',coalesce(prior,''),true);
  RETURN NEW;
END $$;
CREATE TRIGGER retire_contacts AFTER UPDATE OF allowed ON enrollment.authorization
  FOR EACH ROW WHEN (OLD.allowed<>NEW.allowed) EXECUTE FUNCTION enrollment.retire_contacts();
CREATE TRIGGER retire_contacts AFTER UPDATE OF enabled ON enrollment.host
  FOR EACH ROW WHEN (OLD.enabled<>NEW.enabled) EXECUTE FUNCTION enrollment.retire_contacts();
CREATE TRIGGER retire_contacts AFTER UPDATE OF enabled ON enrollment.repository
  FOR EACH ROW WHEN (OLD.enabled<>NEW.enabled) EXECUTE FUNCTION enrollment.retire_contacts();

-- Every address whose original installation still belongs to the project,
-- whether or not its worker is connected. Owner only. Expiry of a session or
-- of the provider's last answer is not a withdrawal. A revoked session is.
CREATE VIEW enrollment.contact_member WITH (security_barrier=true) AS
SELECT a.workspace_id,a.project_id,a.address,a.anchor_session,c.binding_id,r.repository_id,r.project_revision,
  h.host_id,h.actor_id,h.consumer_id,h.tenant_id,h.provider_instance_id,h.registration_id,h.installation_id,
  h.account_id,h.github_user_id,h.role_name,h.policy_revision,h.grant_revision,h.authority_epoch,
  h.expires_at AS host_expires,v.observed_at,v.valid_until
FROM commons.agent_contact a
JOIN enrollment.receipt c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id
  AND c.session_id=a.anchor_session AND c.actor_id=a.actor_id AND c.consumer_id=a.consumer_id
JOIN enrollment.repository r ON r.binding_id=c.binding_id AND r.workspace_id=a.workspace_id AND r.project_id=a.project_id
JOIN enrollment.host h ON h.host_id=c.host_id AND h.actor_id=c.actor_id
JOIN enrollment.authorization v ON v.binding_id=c.binding_id AND v.actor_id=c.actor_id AND v.host_id=c.host_id
JOIN commons.project p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id
JOIN commons.session_grant g ON g.workspace_id=a.workspace_id AND g.project_id=a.project_id
  AND g.session_id=c.session_id AND g.token_hash=c.token_hash AND NOT g.revoked
  AND g.actor_id=c.actor_id AND g.consumer_id=c.consumer_id AND g.role_name='worker'
WHERE a.workspace_id=nullif(current_setting('app.workspace_id',true),'')
  AND a.revoked_at IS NULL AND NOT p.paused AND p.grant_revision=r.project_revision
  AND c.role_name='worker' AND p.policy_revision=c.policy_revision AND h.policy_revision=c.policy_revision
  AND r.enabled AND h.enabled AND v.allowed AND v.observed_at<=clock_timestamp()
  AND h.expires_at>clock_timestamp()
  AND h.tenant_id=r.tenant_id AND h.provider_instance_id=r.provider_instance_id
  AND h.registration_id=r.registration_id AND h.installation_id=r.installation_id AND h.account_id=r.account_id
  AND h.role_name=c.role_name AND h.consumer_id=c.consumer_id AND h.grant_revision=c.grant_revision
  AND h.authority_epoch=c.authority_epoch AND v.authority_epoch=c.authority_epoch
  AND NOT EXISTS (
    SELECT FROM enrollment.receipt associated
    JOIN commons.session_grant revoked ON revoked.workspace_id=associated.workspace_id
      AND revoked.session_id=associated.session_id AND revoked.revoked
    WHERE associated.binding_id=c.binding_id AND associated.host_id=c.host_id AND associated.actor_id=c.actor_id
      AND associated.consumer_id=c.consumer_id AND associated.authority_epoch=c.authority_epoch
      AND associated.grant_revision=c.grant_revision AND associated.policy_revision=c.policy_revision
      AND associated.recorded_at>=c.recorded_at);

-- What the API may know about a peer: its address and how long the provider's
-- latest answer counts. A newer observation that does not match the current
-- installation withholds the peer instead of falling back to the older answer.
CREATE VIEW commons.contact_peer WITH (security_barrier=true) AS
SELECT m.workspace_id,m.project_id,m.address,
  least(m.host_expires,coalesce(o.valid_until,m.valid_until)) AS valid_until
FROM enrollment.contact_member m
LEFT JOIN enrollment.contact_observation o ON o.workspace_id=m.workspace_id AND o.project_id=m.project_id
  AND o.address=m.address AND o.observed_at>m.observed_at
WHERE coalesce(o.valid_until,m.valid_until)>clock_timestamp()
  AND (o.address IS NULL OR (o.observed_at<=clock_timestamp() AND o.anchor_session=m.anchor_session
    AND o.binding_id=m.binding_id AND o.authority_epoch=m.authority_epoch AND o.actor_revision=m.grant_revision
    AND o.policy_revision=m.policy_revision AND o.project_revision=m.project_revision));
GRANT SELECT ON commons.contact_peer TO ac_api;
COMMIT;
