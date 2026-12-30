-- Optional enrollment lane. Requires a separate unprivileged ac_enroll
-- login in the isolated database. Neither this migration nor the API enrolls
-- a trusted host, grants a provider permission or provisions an owner login.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ac_enroll' AND NOT rolsuper
      AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication)
    OR pg_has_role('ac_api','ac_enroll','MEMBER') OR pg_has_role('ac_enroll','ac_api','MEMBER')
    OR pg_has_role('ac_enroll',current_user,'MEMBER') THEN
    RAISE EXCEPTION 'expected isolated enrollment role' USING ERRCODE='42501';
  END IF;
END $$;

-- Cross-workspace directory. Only the trusted connector can read it.
-- Operator-provided host policy covers the already approved installation.
CREATE SCHEMA enrollment;
REVOKE ALL ON SCHEMA enrollment FROM PUBLIC;
CREATE TABLE enrollment.host (
  host_id text, actor_id text, consumer_id text NOT NULL, github_user_id text NOT NULL,
  host_hash text NOT NULL UNIQUE CHECK(host_hash ~ '^[0-9a-f]{64}$'),
  tenant_id text NOT NULL, provider_instance_id text NOT NULL,
  registration_id text NOT NULL, installation_id text NOT NULL, account_id text NOT NULL,
  role_name text NOT NULL CHECK(role_name IN ('observer','worker')),
  policy_revision text NOT NULL, criteria text[] NOT NULL CHECK(cardinality(criteria) BETWEEN 1 AND 32),
  grant_revision bigint NOT NULL CHECK(grant_revision>0), authority_epoch text NOT NULL, enabled boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL, last_checked timestamptz,
  PRIMARY KEY(host_id,actor_id)
);
CREATE TABLE enrollment.repository (
  tenant_id text, provider_instance_id text, repository_id text,
  binding_id text NOT NULL UNIQUE, workspace_id text NOT NULL UNIQUE, project_id text NOT NULL,
  registration_id text NOT NULL, installation_id text NOT NULL, account_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT true, last_checked timestamptz,
  PRIMARY KEY(tenant_id,provider_instance_id,repository_id),
  UNIQUE(provider_instance_id,registration_id,repository_id),
  UNIQUE(binding_id,workspace_id,project_id),
  FOREIGN KEY(workspace_id,project_id) REFERENCES commons.project DEFERRABLE INITIALLY DEFERRED
);
-- A proof belongs to exactly one actor on one installation/repository.
-- Expiry is an authorization stop, never a resource release.
CREATE TABLE enrollment.authorization (
  binding_id text REFERENCES enrollment.repository(binding_id), host_id text, actor_id text,
  authority_epoch text NOT NULL, observed_at timestamptz NOT NULL, valid_until timestamptz NOT NULL,
  allowed boolean NOT NULL DEFAULT false, PRIMARY KEY(binding_id,host_id,actor_id),
  FOREIGN KEY(host_id,actor_id) REFERENCES enrollment.host,
  CHECK(valid_until>observed_at AND valid_until<=observed_at+interval '5 minutes')
);
-- This immutable record doubles as the successful enrollment audit event.
CREATE UNIQUE INDEX unique_session_secret ON commons.session_grant(token_hash);
CREATE TABLE enrollment.receipt (
  host_id text, actor_id text, operation_id text, fingerprint text NOT NULL,
  binding_id text NOT NULL, workspace_id text NOT NULL, project_id text NOT NULL,
  session_id text NOT NULL, consumer_id text NOT NULL, role_name text NOT NULL,
  token_hash text NOT NULL UNIQUE, authority_epoch text NOT NULL,
  policy_revision text NOT NULL, grant_revision bigint NOT NULL, created_workspace boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(host_id,actor_id,operation_id), UNIQUE(workspace_id,session_id),
  FOREIGN KEY(binding_id,workspace_id,project_id) REFERENCES enrollment.repository(binding_id,workspace_id,project_id),
  FOREIGN KEY(binding_id,host_id,actor_id) REFERENCES enrollment.authorization,
  FOREIGN KEY(workspace_id,project_id,actor_id,session_id)
    REFERENCES commons.session_grant(workspace_id,project_id,actor_id,session_id)
);

GRANT USAGE ON SCHEMA enrollment,commons TO ac_enroll;
GRANT SELECT ON ALL TABLES IN SCHEMA enrollment TO ac_enroll;
GRANT UPDATE(last_checked) ON enrollment.host,enrollment.repository TO ac_enroll;
GRANT INSERT ON enrollment.repository,enrollment.receipt,enrollment.authorization TO ac_enroll;
GRANT UPDATE(observed_at,valid_until) ON enrollment.authorization TO ac_enroll;
GRANT SELECT, INSERT ON workspace_clock,project,session_grant TO ac_enroll;
GRANT UPDATE(last_seq) ON workspace_clock TO ac_enroll;
GRANT SELECT ON execution,invitation TO ac_enroll;

-- Scope-filtered metadata only. Never expose the host credential, session
-- digest, operator policy tables or any other workspace through the view.
CREATE VIEW commons.repository_scope WITH (security_barrier=true) AS
SELECT r.workspace_id,r.project_id,r.binding_id,r.tenant_id,r.provider_instance_id,r.repository_id,
  c.session_id,c.actor_id,c.consumer_id,c.role_name,c.grant_revision,c.policy_revision,c.authority_epoch,
  r.enabled AND h.enabled AND v.allowed AND h.expires_at>clock_timestamp()
  AND v.observed_at<=clock_timestamp() AND v.valid_until>clock_timestamp()
  AND h.tenant_id=r.tenant_id AND h.provider_instance_id=r.provider_instance_id
  AND h.registration_id=r.registration_id AND h.installation_id=r.installation_id AND h.account_id=r.account_id
  AND h.grant_revision=c.grant_revision AND h.consumer_id=c.consumer_id AND h.role_name=c.role_name AND h.policy_revision=c.policy_revision
  AND h.authority_epoch=c.authority_epoch AND v.authority_epoch=c.authority_epoch AS live
FROM enrollment.repository r
LEFT JOIN enrollment.receipt c USING(binding_id,workspace_id,project_id)
LEFT JOIN enrollment.host h USING(host_id,actor_id)
LEFT JOIN enrollment.authorization v USING(binding_id,host_id,actor_id)
WHERE r.workspace_id=nullif(current_setting('app.workspace_id',true),'');
GRANT SELECT ON commons.repository_scope TO ac_api,ac_enroll;

-- This policy applies even to existing clients that know nothing about
-- enrollment, including the task, offer, replay and dashboard read paths.
CREATE POLICY repository_grant ON commons.session_grant AS RESTRICTIVE FOR SELECT TO ac_api
USING (
  NOT EXISTS (SELECT FROM commons.repository_scope r WHERE r.workspace_id=session_grant.workspace_id)
  OR EXISTS (
    SELECT FROM commons.repository_scope r JOIN commons.project p USING(workspace_id,project_id)
    WHERE r.workspace_id=session_grant.workspace_id AND r.project_id=session_grant.project_id
      AND r.session_id=session_grant.session_id AND r.actor_id=session_grant.actor_id
      AND r.role_name=session_grant.role_name AND r.consumer_id=session_grant.consumer_id
      AND r.grant_revision=p.grant_revision AND r.policy_revision=p.policy_revision AND r.live
  )
);
-- Enrollment can bootstrap only mapped scopes and non-administrative roles.
CREATE POLICY managed_clock ON workspace_clock AS RESTRICTIVE FOR INSERT TO ac_enroll
  WITH CHECK (EXISTS (SELECT FROM enrollment.repository r WHERE r.workspace_id=workspace_clock.workspace_id
    AND r.tenant_id=workspace_clock.tenant_id AND r.enabled));
CREATE POLICY managed_project ON project AS RESTRICTIVE FOR INSERT TO ac_enroll
  WITH CHECK (EXISTS (SELECT FROM enrollment.repository r WHERE r.workspace_id=project.workspace_id
    AND r.project_id=project.project_id AND r.enabled));
CREATE POLICY managed_session ON session_grant AS RESTRICTIVE FOR INSERT TO ac_enroll
  WITH CHECK (role_name IN ('worker','observer') AND EXISTS (
    SELECT FROM enrollment.repository r WHERE r.workspace_id=session_grant.workspace_id
      AND r.project_id=session_grant.project_id AND r.enabled));
COMMIT;
