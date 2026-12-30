import type { Pool } from 'pg'

// Verify the required schema capabilities and least-privilege boundary, including
// the recovery migration. A database outage must never report successful readiness.
const tables = [
  'workspace_clock','project','session_grant','source_item','task','execution',
  'resource_hold','invitation','admission_proof','bundle','offer','access_receipt',
  'ledger_event','command_receipt','outbox','read_cursor','acknowledgment','clearance'
]
export async function ready(db:Pool) {
  const result=await db.query(`
    SELECT current_user='ac_api' AND NOT r.rolsuper AND NOT r.rolbypassrls
      AND NOT r.rolcreaterole AND NOT r.rolcreatedb
      AND NOT has_schema_privilege('commons','CREATE')
      AND (SELECT count(*) FROM pg_class c WHERE c.relnamespace='commons'::regnamespace
        AND c.relname=ANY($1::text[]) AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity
        AND NOT pg_has_role(c.relowner,'MEMBER'))=cardinality($1::text[])
      AND NOT has_table_privilege('commons.ledger_event','UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('commons.access_receipt','INSERT,UPDATE')
      AND NOT has_table_privilege('commons.session_grant','INSERT,UPDATE')
      AND NOT has_table_privilege('commons.admission_proof','INSERT,UPDATE')
      AND NOT has_table_privilege('commons.clearance','INSERT,UPDATE')
      AND has_table_privilege('commons.outbox','INSERT')
      AND EXISTS(SELECT FROM pg_trigger WHERE tgrelid='commons.task'::regclass
        AND tgname='task_consistency' AND tgenabled IN ('O','A'))
      AND NOT EXISTS(SELECT t.checkpoint_fence,e.grant_revision,i.acked_at,l.evidence_id
        FROM commons.task t,commons.execution e,commons.invitation i,commons.ledger_event l WHERE false)
      AS ok FROM pg_roles r WHERE rolname=current_user`,[tables])
  return result.rows[0]?.ok===true
}
