-- Optional after 007. No dependency on contacts or event hints.
-- No issuer is created, repurposed or enabled here.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
ALTER TABLE enrollment.evidence_issuer
  DROP CONSTRAINT evidence_issuer_purpose_check,
  ADD CONSTRAINT evidence_issuer_purpose_check
    CHECK(purpose IN ('approve_recovery','attest_stopped','revoke_expired_worker'));

-- Distinct from evidence_audit. No live evidence view or command can
-- consume this record as approval, settlement or proof of a worker stop.
CREATE TABLE enrollment.revocation_audit (
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  issuer_id text REFERENCES enrollment.evidence_issuer, request_id text,
  issuer_host text NOT NULL, issuer_actor text NOT NULL, issuer_revision bigint NOT NULL, issuer_epoch text NOT NULL,
  workspace_id text NOT NULL, project_id text NOT NULL, binding_id text NOT NULL,
  project_revision bigint NOT NULL, policy_revision text NOT NULL,
  target_actor text NOT NULL, target_session_id text NOT NULL, target_revision bigint NOT NULL, target_epoch text NOT NULL,
  task_id text NOT NULL, task_version bigint NOT NULL, attempt_id text NOT NULL, fence bigint NOT NULL,
  resource_id text NOT NULL, source_sha256 text NOT NULL CHECK(source_sha256 ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL,
  PRIMARY KEY(issuer_id,request_id), UNIQUE(workspace_id,target_session_id),
  FOREIGN KEY(binding_id,workspace_id,project_id) REFERENCES enrollment.repository(binding_id,workspace_id,project_id),
  FOREIGN KEY(workspace_id,target_session_id) REFERENCES enrollment.receipt(workspace_id,session_id),
  FOREIGN KEY(workspace_id,attempt_id) REFERENCES commons.execution,
  CHECK(observed_at<=recorded_at AND recorded_at<valid_until AND valid_until<=observed_at+interval '5 minutes')
);
ALTER TABLE enrollment.revocation_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrollment.revocation_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON enrollment.revocation_audit USING
  (workspace_id=nullif(current_setting('app.workspace_id',true),''))
  WITH CHECK(workspace_id=nullif(current_setting('app.workspace_id',true),''));
CREATE TRIGGER immutable_revocation BEFORE UPDATE OR DELETE OR TRUNCATE ON enrollment.revocation_audit
  FOR EACH STATEMENT EXECUTE FUNCTION enrollment.immutable_evidence();

-- A current independent issuer may revoke ONLY an expired worker session.
-- The target's previously allowed observation must itself have expired.
-- This view grants no authority to that worker and never substitutes for
-- repository_scope.live in evidence, settlement or enrollment.
CREATE VIEW enrollment.revocation_authority WITH (security_barrier=true) AS
SELECT i.issuer_id,i.host_id AS issuer_host,i.actor_id AS issuer_actor,h.host_hash,
  i.grant_revision AS issuer_revision,i.authority_epoch AS issuer_epoch,
  b.tenant_id,b.workspace_id,b.project_id,b.binding_id,b.project_revision,p.policy_revision,
  x.session_id AS target_session_id,x.actor_id AS target_actor,x.grant_revision AS target_revision,
  x.authority_epoch AS target_epoch,s.revoked,e.attempt_id,e.task_id,e.fence,t.version AS task_version,d.resource_id,
  greatest(s.expires_at,e.expires_at,u.valid_until) AS expired_by,
  least(i.expires_at,h.expires_at,v.valid_until,a.expires_at) AS expires_at
FROM enrollment.evidence_issuer i
JOIN enrollment.host h ON h.host_id=i.host_id AND h.actor_id=i.actor_id
JOIN enrollment.authorization v ON v.binding_id=i.binding_id AND v.host_id=i.host_id AND v.actor_id=i.actor_id
JOIN enrollment.repository b ON b.binding_id=i.binding_id AND b.enabled
JOIN commons.workspace_clock w ON w.workspace_id=b.workspace_id AND w.tenant_id=b.tenant_id
JOIN commons.project p ON p.workspace_id=b.workspace_id AND p.project_id=b.project_id AND NOT p.paused
JOIN enrollment.receipt x ON x.binding_id=b.binding_id AND x.workspace_id=b.workspace_id AND x.project_id=b.project_id
JOIN enrollment.host a ON a.host_id=x.host_id AND a.actor_id=x.actor_id
JOIN enrollment.authorization u ON u.binding_id=b.binding_id AND u.host_id=x.host_id AND u.actor_id=x.actor_id
JOIN commons.session_grant s ON s.workspace_id=x.workspace_id AND s.session_id=x.session_id
  AND s.actor_id=x.actor_id AND s.project_id=x.project_id AND s.consumer_id=x.consumer_id
  AND s.role_name=x.role_name AND s.token_hash=x.token_hash
JOIN commons.execution e ON e.workspace_id=s.workspace_id AND e.project_id=s.project_id
  AND e.session_id=s.session_id AND e.actor_id=s.actor_id AND e.closed_at IS NULL
JOIN commons.task t ON t.workspace_id=e.workspace_id AND t.project_id=e.project_id
  AND t.task_id=e.task_id AND t.fence=e.fence AND t.state='active' AND t.policy_revision=p.policy_revision
JOIN commons.resource_hold d ON d.workspace_id=e.workspace_id AND d.attempt_id=e.attempt_id AND d.released_at IS NULL
JOIN commons.source_item src ON src.workspace_id=t.workspace_id AND src.project_id=t.project_id
  AND src.source_id=t.source_id AND src.request_key=t.request_key AND src.resource_id=d.resource_id
WHERE b.workspace_id=nullif(current_setting('app.workspace_id',true),'')
  AND i.purpose='revoke_expired_worker' AND i.enabled AND h.enabled AND v.allowed
  AND h.role_name='observer' AND h.tenant_id=b.tenant_id AND h.provider_instance_id=b.provider_instance_id
  AND h.registration_id=b.registration_id AND h.installation_id=b.installation_id AND h.account_id=b.account_id
  AND i.project_revision=b.project_revision AND p.grant_revision=b.project_revision AND e.grant_revision=b.project_revision
  AND i.policy_revision=p.policy_revision AND h.policy_revision=p.policy_revision AND h.criteria=p.criteria
  AND i.grant_revision=h.grant_revision AND v.authority_epoch=h.authority_epoch AND i.authority_epoch=h.authority_epoch
  AND v.observed_at<=clock_timestamp() AND v.valid_until>clock_timestamp() AND i.expires_at>clock_timestamp()
  AND h.expires_at>clock_timestamp() AND h.host_id<>a.host_id AND h.actor_id<>a.actor_id
  AND h.github_user_id<>a.github_user_id
  AND NOT EXISTS (SELECT FROM enrollment.host m WHERE m.tenant_id=b.tenant_id
    AND m.provider_instance_id=b.provider_instance_id AND m.role_name='coordinator'
    AND (m.github_user_id=h.github_user_id OR m.actor_id=h.actor_id OR m.host_id=h.host_id))
  AND a.enabled AND a.expires_at>clock_timestamp() AND a.tenant_id=b.tenant_id
  AND a.provider_instance_id=b.provider_instance_id AND a.registration_id=b.registration_id
  AND a.installation_id=b.installation_id AND a.account_id=b.account_id
  AND a.consumer_id=x.consumer_id AND a.role_name='worker' AND x.role_name='worker'
  AND a.policy_revision=p.policy_revision AND x.policy_revision=p.policy_revision AND a.criteria=p.criteria
  AND a.grant_revision=x.grant_revision AND a.authority_epoch=x.authority_epoch
  AND u.allowed AND u.authority_epoch=x.authority_epoch AND u.valid_until<=clock_timestamp()
  AND s.expires_at<=clock_timestamp() AND e.expires_at<=clock_timestamp();
REVOKE ALL ON enrollment.revocation_authority,enrollment.revocation_audit FROM PUBLIC,ac_api,ac_enroll;
COMMIT;
