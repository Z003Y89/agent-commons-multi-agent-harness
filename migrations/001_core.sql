-- Apply as the isolated migration owner. ac_api is a separate, unprivileged role.
BEGIN;
CREATE SCHEMA commons;
REVOKE ALL ON SCHEMA commons FROM PUBLIC;
GRANT USAGE ON SCHEMA commons TO ac_api;
SET LOCAL search_path = commons, pg_catalog;

CREATE TABLE workspace_clock (
  workspace_id text PRIMARY KEY, tenant_id text NOT NULL,
  last_seq bigint NOT NULL DEFAULT 0 CHECK(last_seq >= 0)
);
CREATE TABLE project (
  workspace_id text REFERENCES workspace_clock, project_id text,
  paused boolean NOT NULL DEFAULT false, grant_revision bigint NOT NULL DEFAULT 1,
  policy_revision text NOT NULL, criteria text[] NOT NULL CHECK(cardinality(criteria) BETWEEN 1 AND 32),
  PRIMARY KEY(workspace_id,project_id)
);
-- One client session has exactly one project grant in this slice.
CREATE TABLE session_grant (
  workspace_id text, project_id text NOT NULL, actor_id text NOT NULL, session_id text,
  token_hash text NOT NULL, role_name text NOT NULL CHECK(role_name IN ('worker','observer','coordinator')),
  consumer_id text NOT NULL, expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace_id,session_id), UNIQUE(workspace_id,token_hash),
  UNIQUE(workspace_id,project_id,actor_id,session_id),
  FOREIGN KEY(workspace_id,project_id) REFERENCES project
);
CREATE TABLE source_item (
  workspace_id text, project_id text, source_id text, request_key text,
  resource_id text NOT NULL, eligible boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace_id,project_id,source_id,request_key),
  FOREIGN KEY(workspace_id,project_id) REFERENCES project
);
CREATE TABLE task (
  workspace_id text, project_id text NOT NULL, task_id text,
  source_id text NOT NULL, request_key text NOT NULL, title text NOT NULL, next_action text NOT NULL,
  state text NOT NULL CHECK(state IN ('proposed','ready','active','blocked','in_review',
    'awaiting_verification','verified','cancelled','superseded')),
  version bigint NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 9007199254740991),
  fence bigint NOT NULL DEFAULT 0 CHECK(fence BETWEEN 0 AND 9007199254740991),
  policy_revision text, missing text[] NOT NULL DEFAULT '{}',
  next_actor_id text, next_check_at timestamptz, eta_at timestamptz,
  checkpoint_id text, progress text, artifact_id text, reason text,
  priority integer NOT NULL DEFAULT 0, deadline timestamptz,
  ready_at timestamptz, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,task_id), UNIQUE(workspace_id,project_id,task_id),
  UNIQUE(workspace_id,project_id,source_id,request_key),
  FOREIGN KEY(workspace_id,project_id,source_id,request_key) REFERENCES source_item
);
CREATE INDEX ready_queue ON task(workspace_id,project_id,priority DESC,deadline,ready_at,task_id) WHERE state='ready';
CREATE TABLE execution (
  workspace_id text, project_id text NOT NULL, task_id text NOT NULL, attempt_id text,
  actor_id text NOT NULL, session_id text NOT NULL, fence bigint NOT NULL,
  expires_at timestamptz NOT NULL, closed_at timestamptz,
  PRIMARY KEY(workspace_id,attempt_id), UNIQUE(workspace_id,task_id,fence),
  FOREIGN KEY(workspace_id,project_id,task_id) REFERENCES task(workspace_id,project_id,task_id),
  FOREIGN KEY(workspace_id,project_id,actor_id,session_id) REFERENCES session_grant(workspace_id,project_id,actor_id,session_id)
);
CREATE UNIQUE INDEX one_open_execution ON execution(workspace_id,task_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX one_worker ON execution(workspace_id,actor_id) WHERE closed_at IS NULL;
CREATE TABLE resource_hold (
  workspace_id text, attempt_id text, resource_id text NOT NULL, released_at timestamptz,
  PRIMARY KEY(workspace_id,attempt_id), FOREIGN KEY(workspace_id,attempt_id) REFERENCES execution
);
CREATE UNIQUE INDEX one_holder ON resource_hold(workspace_id,resource_id) WHERE released_at IS NULL;
CREATE TABLE invitation (
  workspace_id text, task_id text NOT NULL, invitation_id text, recipient_id text NOT NULL,
  phase text NOT NULL CHECK(phase IN ('reserved','offered','acked','admitted','claimed')),
  expires_at timestamptz NOT NULL, session_id text, evidence_id text, grant_revision bigint NOT NULL,
  PRIMARY KEY(workspace_id,invitation_id), FOREIGN KEY(workspace_id,task_id) REFERENCES task
);
CREATE UNIQUE INDEX one_invitation ON invitation(workspace_id,task_id) WHERE phase <> 'claimed';
CREATE UNIQUE INDEX one_next ON invitation(workspace_id,recipient_id) WHERE phase <> 'claimed';
CREATE TABLE admission_proof (
  workspace_id text, evidence_id text, invitation_id text NOT NULL, session_id text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,evidence_id), FOREIGN KEY(workspace_id,invitation_id) REFERENCES invitation,
  FOREIGN KEY(workspace_id,session_id) REFERENCES session_grant
);
CREATE TABLE bundle (
  workspace_id text, bundle_id text, task_id text NOT NULL, checkpoint_id text NOT NULL,
  accessible boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace_id,bundle_id), FOREIGN KEY(workspace_id,task_id) REFERENCES task
);
CREATE TABLE offer (
  workspace_id text, offer_id text, task_id text NOT NULL, recipient_id text NOT NULL,
  attempt_id text NOT NULL, bundle_id text NOT NULL, expires_at timestamptz NOT NULL, closed_at timestamptz,
  PRIMARY KEY(workspace_id,offer_id), FOREIGN KEY(workspace_id,task_id) REFERENCES task,
  FOREIGN KEY(workspace_id,attempt_id) REFERENCES execution, FOREIGN KEY(workspace_id,bundle_id) REFERENCES bundle
);
CREATE UNIQUE INDEX one_offer ON offer(workspace_id,task_id) WHERE closed_at IS NULL;
CREATE TABLE access_receipt (
  workspace_id text, access_receipt_id text, offer_id text NOT NULL, bundle_id text NOT NULL,
  session_id text NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY(workspace_id,access_receipt_id), FOREIGN KEY(workspace_id,offer_id) REFERENCES offer,
  FOREIGN KEY(workspace_id,bundle_id) REFERENCES bundle, FOREIGN KEY(workspace_id,session_id) REFERENCES session_grant
);
CREATE TABLE ledger_event (
  workspace_id text, project_id text NOT NULL, seq bigint NOT NULL, event_id text NOT NULL,
  task_id text NOT NULL, task_version bigint NOT NULL, actor_id text NOT NULL, session_id text NOT NULL,
  kind text NOT NULL, recorded_at timestamptz NOT NULL, reference_id text, policy_revision text,
  PRIMARY KEY(workspace_id,seq), UNIQUE(workspace_id,event_id), UNIQUE(workspace_id,task_id,task_version),
  FOREIGN KEY(workspace_id,project_id,task_id) REFERENCES task(workspace_id,project_id,task_id),
  FOREIGN KEY(workspace_id,project_id,actor_id,session_id) REFERENCES session_grant(workspace_id,project_id,actor_id,session_id)
);
CREATE INDEX project_feed ON ledger_event(workspace_id,project_id,seq);
CREATE TABLE command_receipt (
  workspace_id text, actor_id text, idempotency_key text, fingerprint text NOT NULL,
  event_id text NOT NULL, result jsonb NOT NULL,
  PRIMARY KEY(workspace_id,actor_id,idempotency_key), FOREIGN KEY(workspace_id,event_id) REFERENCES ledger_event(workspace_id,event_id)
);
CREATE TABLE outbox (
  workspace_id text, event_id text, destination text DEFAULT 'internal' CHECK(destination='internal'),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(), state text NOT NULL DEFAULT 'pending',
  PRIMARY KEY(workspace_id,event_id,destination), FOREIGN KEY(workspace_id,event_id) REFERENCES ledger_event(workspace_id,event_id)
);
CREATE TABLE read_cursor (
  workspace_id text, cursor_id text, session_id text NOT NULL, consumer_id text NOT NULL,
  project_id text NOT NULL, grant_revision bigint NOT NULL, seq bigint NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 days',
  PRIMARY KEY(workspace_id,cursor_id), FOREIGN KEY(workspace_id,session_id) REFERENCES session_grant
);
CREATE TABLE acknowledgment (
  workspace_id text, session_id text, consumer_id text, seq bigint NOT NULL,
  PRIMARY KEY(workspace_id,session_id,consumer_id), FOREIGN KEY(workspace_id,session_id) REFERENCES session_grant
);

DO $$
DECLARE rel text;
BEGIN
  FOR rel IN SELECT tablename FROM pg_tables WHERE schemaname='commons' LOOP
    EXECUTE format('ALTER TABLE commons.%I ENABLE ROW LEVEL SECURITY',rel);
    EXECUTE format('ALTER TABLE commons.%I FORCE ROW LEVEL SECURITY',rel);
    EXECUTE format('CREATE POLICY scoped ON commons.%I USING
      (workspace_id = nullif(current_setting(''app.workspace_id'', true),''''))
      WITH CHECK (workspace_id = nullif(current_setting(''app.workspace_id'', true),''''))',rel);
  END LOOP;
END $$;
GRANT SELECT ON ALL TABLES IN SCHEMA commons TO ac_api;
GRANT INSERT, UPDATE ON task,execution,resource_hold,offer,invitation,acknowledgment TO ac_api;
GRANT INSERT ON command_receipt,ledger_event,outbox,read_cursor TO ac_api;
GRANT UPDATE(last_seq) ON workspace_clock TO ac_api;
COMMIT;
