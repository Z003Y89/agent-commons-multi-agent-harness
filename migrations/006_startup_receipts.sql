-- Managed worker observations only. No link to task admission or ownership.
BEGIN;
SET LOCAL search_path=commons,pg_catalog,pg_temp;
CREATE TABLE startup_receipt (
  workspace_id text, event_id text, project_id text NOT NULL,
  actor_id text NOT NULL, consumer_id text NOT NULL, session_id text NOT NULL,
  binding_id text NOT NULL, launch_id text NOT NULL, launch_fence bigint NOT NULL,
  fingerprint text NOT NULL, kind text NOT NULL CHECK(kind IN ('session_open','check_in')),
  issued_at timestamptz NOT NULL, deadline timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,event_id),
  UNIQUE(workspace_id,project_id,actor_id,consumer_id,launch_fence,kind),
  UNIQUE(workspace_id,project_id,actor_id,consumer_id,launch_id,kind),
  FOREIGN KEY(workspace_id,project_id,actor_id,session_id)
    REFERENCES session_grant(workspace_id,project_id,actor_id,session_id),
  FOREIGN KEY(binding_id,workspace_id,project_id)
    REFERENCES enrollment.repository(binding_id,workspace_id,project_id),
  CHECK(launch_fence BETWEEN 1 AND 9007199254740991),
  CHECK(issued_at<=recorded_at AND recorded_at<deadline)
);
ALTER TABLE startup_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE startup_receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON startup_receipt
  USING(workspace_id=nullif(current_setting('app.workspace_id',true),''))
  WITH CHECK(workspace_id=nullif(current_setting('app.workspace_id',true),''));
GRANT SELECT, INSERT ON startup_receipt TO ac_api;
COMMIT;
