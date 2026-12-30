import { createHash } from 'node:crypto'

// The original migrations are also pinned by the release ledger. Keep 002
// byte-identical for new installs and previously migrated databases.
const recoveryHash='73fd5b416e9faf8d902b10da1b0044aad29f3e58613936e8990359acf4ebb54a'
const originalUpdate=`UPDATE execution e SET grant_revision=p.grant_revision FROM project p
  WHERE p.workspace_id=e.workspace_id AND p.project_id=e.project_id;`

const guard=`
SET LOCAL search_path=commons,pg_catalog,pg_temp;
SET LOCAL lock_timeout='5s';
DO $owner_check$
BEGIN
  IF current_user <> 'ac_owner' OR current_setting('row_security') <> 'on'
     OR nullif(current_setting('app.workspace_id', true),'') IS NOT NULL
     OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('ac_owner','ac_api')
       AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb))
     OR pg_has_role('ac_api','ac_owner','MEMBER')
     OR has_schema_privilege('ac_api','commons','CREATE')
     OR (SELECT nspowner FROM pg_namespace WHERE nspname='commons') IS DISTINCT FROM 'ac_owner'::regrole::oid
  THEN
    RAISE EXCEPTION 'expected isolated migration owner and unscoped connection' USING ERRCODE='42501';
  END IF;
END
$owner_check$;
LOCK TABLE commons.workspace_clock, commons.project, commons.session_grant, commons.source_item,
  commons.task, commons.execution, commons.resource_hold, commons.invitation,
  commons.ledger_event IN ACCESS EXCLUSIVE MODE;
DO $schema_check$
BEGIN
  IF (SELECT count(*) FROM pg_class c
    WHERE c.relnamespace='commons'::regnamespace AND c.relkind='r'
      AND c.relowner='ac_owner'::regrole AND c.relrowsecurity AND c.relforcerowsecurity
      AND c.relname IN ('workspace_clock','project','session_grant','source_item','task',
        'execution','resource_hold','invitation','ledger_event')
      AND (SELECT count(*) FROM pg_policy WHERE polrelid=c.oid)=1
      AND EXISTS(SELECT FROM pg_policy WHERE polrelid=c.oid AND polname='scoped'
        AND polcmd='*' AND polqual IS NOT NULL AND polwithcheck IS NOT NULL)) <> 9
  THEN
    RAISE EXCEPTION 'unexpected ownership or workspace policies' USING ERRCODE='42501';
  END IF;
END
$schema_check$;`

// Only the directory can be enumerated, only by the schema owner, only
// within this DO statement. No other session can observe the extra policy.
// All domain reads and updates use both workspace predicates and forced RLS.
const scopedUpdate=`
DO $backfill$
DECLARE
  scope_id text;
BEGIN
  CREATE POLICY migration_inventory ON commons.workspace_clock FOR SELECT TO ac_owner USING (true);
  FOR scope_id IN SELECT workspace_id FROM commons.workspace_clock ORDER BY workspace_id LOOP
    IF scope_id='' THEN
      RAISE EXCEPTION 'invalid workspace' USING ERRCODE='23514';
    END IF;
    PERFORM set_config('app.workspace_id',scope_id,true);

    IF EXISTS (
      SELECT FROM commons.task t
      LEFT JOIN commons.source_item s USING(workspace_id,project_id,source_id,request_key)
      LEFT JOIN commons.execution e ON e.workspace_id=t.workspace_id AND e.task_id=t.task_id AND e.closed_at IS NULL
      LEFT JOIN commons.resource_hold h ON h.workspace_id=e.workspace_id AND h.attempt_id=e.attempt_id AND h.released_at IS NULL
      WHERE t.workspace_id=scope_id AND (s.resource_id IS NULL
        OR (t.state='active')<>(e.attempt_id IS NOT NULL)
        OR (e.attempt_id IS NOT NULL AND (t.fence<>e.fence OR t.project_id<>e.project_id
          OR t.next_actor_id IS DISTINCT FROM e.actor_id OR s.resource_id IS DISTINCT FROM h.resource_id)))
    ) OR EXISTS (
      SELECT FROM commons.execution e
      LEFT JOIN commons.task t USING(workspace_id,project_id,task_id)
      LEFT JOIN commons.resource_hold h ON h.workspace_id=e.workspace_id AND h.attempt_id=e.attempt_id
      WHERE e.workspace_id=scope_id AND (t.task_id IS NULL OR e.fence<1 OR e.fence>t.fence
        OR (e.closed_at IS NOT NULL AND h.attempt_id IS NOT NULL AND h.released_at IS NULL))
    ) THEN
      RAISE EXCEPTION 'inconsistent legacy execution or hold' USING ERRCODE='23514';
    END IF;

    UPDATE commons.execution e SET grant_revision=p.grant_revision FROM commons.project p
      WHERE e.workspace_id=scope_id AND p.workspace_id=scope_id AND p.project_id=e.project_id;
    IF EXISTS (
      SELECT FROM commons.execution e LEFT JOIN commons.project p USING(workspace_id,project_id)
      WHERE e.workspace_id=scope_id AND (p.grant_revision IS NULL OR e.grant_revision IS DISTINCT FROM p.grant_revision)
    ) THEN
      RAISE EXCEPTION 'incomplete grant revision backfill' USING ERRCODE='23514';
    END IF;
  END LOOP;
  PERFORM set_config('app.workspace_id','',true);
  DROP POLICY migration_inventory ON commons.workspace_clock;
END
$backfill$;`

/**
 * Return a single transaction body for a verified 001-only database.
 * The migration runner must hold its migration lock, check history, execute
 * this body and record the 002 hash plus upgrade variant before COMMIT.
 * Never call this helper from the runtime API.
 */
export function populatedUpgradeSql(recoverySqlText:string):string {
  if (createHash('sha256').update(recoverySqlText).digest('hex')!==recoveryHash) {
    throw new Error('Unrecognized recovery migration')
  }
  const body=recoverySqlText.replace(/^BEGIN;\s*SET LOCAL search_path=commons,pg_catalog;/,'')
    .replace(/COMMIT;\s*$/,'')
  if (body.split(originalUpdate).length!==2 || /^(?:BEGIN|COMMIT);/m.test(body)) {
    throw new Error('Unexpected migration structure')
  }
  return guard+'\n'+body.replace(originalUpdate,()=>scopedUpdate)
}
