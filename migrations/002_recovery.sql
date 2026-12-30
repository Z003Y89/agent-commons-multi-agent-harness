BEGIN;
SET LOCAL search_path=commons,pg_catalog;

-- Retain expired invitations until explicit independent clearance. An invitation
-- at any phase, including pre-ACK, might have triggered an external start.
ALTER TABLE invitation DROP CONSTRAINT invitation_phase_check;
ALTER TABLE invitation ADD CHECK(phase IN ('reserved','offered','acked','admitted','claimed','retired'));
DROP INDEX one_invitation;
DROP INDEX one_next;
CREATE UNIQUE INDEX one_invitation ON invitation(workspace_id,task_id) WHERE phase NOT IN ('claimed','retired');
CREATE UNIQUE INDEX one_next ON invitation(workspace_id,recipient_id) WHERE phase NOT IN ('claimed','retired');
CREATE TABLE clearance (
  workspace_id text, evidence_id text, invitation_id text NOT NULL, task_version bigint NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(), safe_to_retire boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace_id,evidence_id), FOREIGN KEY(workspace_id,invitation_id) REFERENCES invitation
);
ALTER TABLE clearance ENABLE ROW LEVEL SECURITY;
ALTER TABLE clearance FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON clearance USING (workspace_id=nullif(current_setting('app.workspace_id', true),''))
  WITH CHECK (workspace_id=nullif(current_setting('app.workspace_id', true),''));
GRANT SELECT ON clearance TO ac_api;

-- Preserve the latest durable checkpoint across attempts. Require a *new*
-- checkpoint from that attempt to offer or release.
ALTER TABLE task ADD COLUMN checkpoint_fence bigint;
ALTER TABLE execution ADD COLUMN grant_revision bigint;
UPDATE execution e SET grant_revision=p.grant_revision FROM project p
  WHERE p.workspace_id=e.workspace_id AND p.project_id=e.project_id;
ALTER TABLE execution ALTER COLUMN grant_revision SET NOT NULL;
ALTER TABLE invitation ADD COLUMN acked_at timestamptz;
ALTER TABLE ledger_event ADD COLUMN evidence_id text;

-- A claim, its matching fence and its exclusive hold must commit together.
CREATE FUNCTION check_execution() RETURNS trigger LANGUAGE plpgsql
SET search_path=commons,pg_catalog AS $$
DECLARE target text;
BEGIN
  IF TG_TABLE_NAME='resource_hold' THEN
    SELECT task_id INTO STRICT target FROM execution WHERE workspace_id=NEW.workspace_id AND attempt_id=NEW.attempt_id;
  ELSE
    target:=NEW.task_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM task t JOIN source_item s USING(workspace_id,project_id,source_id,request_key)
    LEFT JOIN execution e ON e.workspace_id=t.workspace_id AND e.task_id=t.task_id AND e.closed_at IS NULL
    LEFT JOIN resource_hold h ON h.workspace_id=e.workspace_id AND h.attempt_id=e.attempt_id AND h.released_at IS NULL
    WHERE t.workspace_id=NEW.workspace_id AND t.task_id=target AND (
      (t.state='active')<>(e.attempt_id IS NOT NULL)
      OR (e.attempt_id IS NOT NULL AND (t.fence<>e.fence OR t.next_actor_id IS DISTINCT FROM e.actor_id
          OR s.resource_id IS DISTINCT FROM h.resource_id)))
  ) OR EXISTS (
    SELECT 1 FROM execution e JOIN resource_hold h USING(workspace_id,attempt_id)
    WHERE e.workspace_id=NEW.workspace_id AND e.task_id=target AND e.closed_at IS NOT NULL AND h.released_at IS NULL
  ) THEN
    RAISE EXCEPTION 'inconsistent execution' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER task_consistency AFTER INSERT OR UPDATE ON task
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_execution();
CREATE CONSTRAINT TRIGGER attempt_consistency AFTER INSERT OR UPDATE ON execution
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_execution();
CREATE CONSTRAINT TRIGGER hold_consistency AFTER INSERT OR UPDATE ON resource_hold
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_execution();
COMMIT;
