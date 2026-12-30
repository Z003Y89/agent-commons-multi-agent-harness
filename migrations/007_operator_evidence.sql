-- Optional owner-only evidence command. No operator, credential, policy
-- approval, resource release or session is provisioned by this migration.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
CREATE TABLE enrollment.evidence_issuer (
  issuer_id text PRIMARY KEY, binding_id text NOT NULL,
  host_id text NOT NULL, actor_id text NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('approve_recovery','attest_stopped')),
  project_revision bigint NOT NULL, policy_revision text NOT NULL,
  grant_revision bigint NOT NULL, authority_epoch text NOT NULL,
  expires_at timestamptz NOT NULL, enabled boolean NOT NULL DEFAULT false,
  FOREIGN KEY(binding_id,host_id,actor_id) REFERENCES enrollment.authorization
);
CREATE TABLE enrollment.evidence_audit (
  workspace_id text, evidence_id text, project_id text NOT NULL, binding_id text NOT NULL,
  issuer_id text NOT NULL REFERENCES enrollment.evidence_issuer, issuer_host text NOT NULL,
  issuer_actor text NOT NULL, issuer_revision bigint NOT NULL, issuer_epoch text NOT NULL,
  target_session_id text NOT NULL, target_actor text NOT NULL, target_epoch text NOT NULL,
  target_revision bigint NOT NULL, project_revision bigint NOT NULL, policy_revision text NOT NULL,
  action text NOT NULL CHECK(action IN ('approve_recovery','attest_stopped')),
  request_id text NOT NULL, fingerprint text NOT NULL, source_sha256 text NOT NULL,
  subject_id text NOT NULL, observed_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), valid_until timestamptz NOT NULL,
  PRIMARY KEY(workspace_id,evidence_id), UNIQUE(issuer_id,request_id),
  FOREIGN KEY(binding_id,workspace_id,project_id) REFERENCES enrollment.repository(binding_id,workspace_id,project_id),
  FOREIGN KEY(workspace_id,target_session_id) REFERENCES enrollment.receipt(workspace_id,session_id),
  CHECK(observed_at<=recorded_at AND recorded_at<valid_until AND valid_until<=observed_at+interval '5 minutes')
);
CREATE FUNCTION enrollment.immutable_evidence() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN RAISE EXCEPTION 'immutable evidence' USING ERRCODE='42501'; END $$;
CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE OR TRUNCATE ON enrollment.evidence_audit
  FOR EACH STATEMENT EXECUTE FUNCTION enrollment.immutable_evidence();
CREATE TRIGGER retain_issuer BEFORE DELETE OR TRUNCATE ON enrollment.evidence_issuer
  FOR EACH STATEMENT EXECUTE FUNCTION enrollment.immutable_evidence();
-- Never recycle an issuer ID, or revive approvals by re-enabling a grant.
CREATE TRIGGER retire_only AFTER UPDATE ON enrollment.evidence_issuer FOR EACH ROW
  WHEN (NOT OLD.enabled OR NEW.enabled OR
    (to_jsonb(OLD)-'enabled') IS DISTINCT FROM (to_jsonb(NEW)-'enabled'))
  EXECUTE FUNCTION enrollment.immutable_evidence();

-- No API or enrollment role can enumerate the operator directory. The owner
-- must authenticate the independent observer with the original host secret.
CREATE VIEW enrollment.evidence_authority WITH (security_barrier=true) AS
SELECT i.issuer_id,i.purpose,i.host_id AS issuer_host,i.actor_id AS issuer_actor,
  i.grant_revision AS issuer_revision,i.authority_epoch AS issuer_epoch,h.host_hash,
  r.tenant_id,r.workspace_id,r.project_id,r.binding_id,r.project_revision,r.policy_revision,
  r.session_id AS target_session_id,r.actor_id AS target_actor,r.authority_epoch AS target_epoch,
  r.grant_revision AS target_revision,s.revoked,s.role_name,s.token_hash,
  least(i.expires_at,h.expires_at,v.valid_until,t.expires_at,u.valid_until) AS expires_at
FROM enrollment.evidence_issuer i
JOIN enrollment.host h ON h.host_id=i.host_id AND h.actor_id=i.actor_id
JOIN enrollment.authorization v ON v.binding_id=i.binding_id AND v.host_id=i.host_id AND v.actor_id=i.actor_id
JOIN enrollment.repository b ON b.binding_id=i.binding_id
JOIN commons.repository_scope r ON r.binding_id=b.binding_id
JOIN commons.project p ON p.workspace_id=r.workspace_id AND p.project_id=r.project_id
JOIN enrollment.receipt c ON c.workspace_id=r.workspace_id AND c.session_id=r.session_id
JOIN enrollment.host t ON t.host_id=c.host_id AND t.actor_id=c.actor_id
JOIN enrollment.authorization u ON u.binding_id=r.binding_id AND u.host_id=c.host_id AND u.actor_id=c.actor_id
JOIN commons.session_grant s ON s.workspace_id=r.workspace_id AND s.session_id=r.session_id
  AND s.project_id=r.project_id AND s.actor_id=r.actor_id AND s.consumer_id=r.consumer_id
  AND s.role_name=r.role_name AND s.token_hash=c.token_hash
WHERE r.live AND i.enabled AND h.enabled AND v.allowed AND NOT p.paused
  AND h.role_name='observer' AND h.tenant_id=b.tenant_id AND h.provider_instance_id=b.provider_instance_id
  AND h.registration_id=b.registration_id AND h.installation_id=b.installation_id AND h.account_id=b.account_id
  AND i.project_revision=r.project_revision AND p.grant_revision=r.project_revision
  AND i.policy_revision=r.policy_revision AND h.policy_revision=p.policy_revision
  AND p.policy_revision=r.policy_revision AND h.criteria=p.criteria AND t.criteria=p.criteria
  AND i.grant_revision=h.grant_revision AND v.authority_epoch=h.authority_epoch AND i.authority_epoch=h.authority_epoch
  AND v.observed_at<=clock_timestamp() AND v.valid_until>clock_timestamp()
  AND h.expires_at>clock_timestamp() AND i.expires_at>clock_timestamp()
  AND h.host_id<>t.host_id AND h.actor_id<>t.actor_id AND h.github_user_id<>t.github_user_id
  AND NOT EXISTS (SELECT FROM enrollment.host m WHERE m.tenant_id=b.tenant_id
    AND m.provider_instance_id=b.provider_instance_id AND m.role_name='coordinator'
    AND (m.github_user_id=h.github_user_id OR m.actor_id=h.actor_id OR m.host_id=h.host_id));

-- Consumers only receive live scoped references. Digests, reviewer details
-- and all request material stay in the owner-only directory.
CREATE VIEW commons.live_operator_evidence WITH (security_barrier=true) AS
SELECT a.workspace_id,a.evidence_id,a.action,a.subject_id,a.target_session_id,
  least(a.valid_until,v.expires_at) AS valid_until
FROM enrollment.evidence_audit a JOIN enrollment.evidence_authority v USING
  (workspace_id,project_id,binding_id,issuer_id,issuer_host,issuer_actor,issuer_revision,issuer_epoch,
   target_session_id,target_actor,target_epoch,target_revision,project_revision,policy_revision)
WHERE a.action=v.purpose AND a.valid_until>clock_timestamp() AND a.recorded_at<=clock_timestamp()
  AND a.workspace_id=nullif(current_setting('app.workspace_id',true),'');
GRANT SELECT ON commons.live_operator_evidence TO ac_api,ac_enroll;
COMMIT;
