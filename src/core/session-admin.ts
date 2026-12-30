import type { ClientBase } from 'pg'
import { id, identifier } from './contract.ts'

export interface OfflineRequest {
  operation:'renew'|'issue_worker'|'recover_coordinator'
  tenant_id:string
  workspace_id:string
  project_id:string
  actor_id:string
  consumer_id:string
  previous_session_id:string|null
  token_hash:string
  ttl_seconds:number
}

function check(value:unknown):asserts value {
  if (!value) throw new Error('Offline session request denied')
}

function validate(request:OfflineRequest) {
  const keys=['operation','tenant_id','workspace_id','project_id','actor_id','consumer_id',
    'previous_session_id','token_hash','ttl_seconds']
  check(request && Object.keys(request).length===keys.length && keys.every(k=>Object.hasOwn(request,k)))
  const {operation,previous_session_id:previous,ttl_seconds:ttl,token_hash:hash}=request
  check(['renew','issue_worker','recover_coordinator'].includes(operation))
  for (const field of [request.tenant_id,request.workspace_id,request.project_id,request.actor_id,request.consumer_id]) {
    check(typeof field==='string' && identifier.test(field))
  }
  check(operation==='issue_worker'?previous===null:typeof previous==='string' && identifier.test(previous))
  check(Number.isSafeInteger(ttl) && ttl>=60 && ttl<=604800)
  check(typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash))
}

// Local operator boundary only. The caller must attest the intended actor,
// use a new dedicated connection, and retain a fresh credential privately.
// A replacement never inherits a lease, cursor, invitation or receipt.
export async function issueOfflineSession(client:ClientBase,request:OfflineRequest) {
  const input={...request}
  validate(input)
  const {operation,workspace_id:w,project_id:p,actor_id:a,consumer_id:consumer,previous_session_id:previous}=input
  const recovery=operation==='recover_coordinator'
  await client.query('BEGIN')
  try {
    await client.query("SET LOCAL search_path=commons,pg_catalog,pg_temp; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'")
    const owner=await client.query(`SELECT current_database() AS database_name,
      to_regnamespace('enrollment') IS NOT NULL AS enrollment
      FROM pg_roles WHERE rolname=current_user AND rolname='ac_owner' AND NOT rolsuper AND NOT rolbypassrls
      AND NOT rolcreaterole AND NOT rolcreatedb AND current_setting('row_security')='on'
      AND nullif(current_setting('app.workspace_id',true),'') IS NULL
      AND NOT pg_has_role('ac_api','ac_owner','MEMBER')
      AND (SELECT count(*) FROM pg_class WHERE relnamespace='commons'::regnamespace
        AND relname IN ('workspace_clock','project','session_grant','execution','invitation','clearance')
        AND relowner='ac_owner'::regrole AND relrowsecurity AND relforcerowsecurity)=6`)
    check(owner.rowCount===1)
    const database=owner.rows[0].database_name
    check(recovery?/^agent_commons_restore_[a-z0-9_]+$/.test(database):database==='agent_commons')
    await client.query("SELECT set_config('app.workspace_id',$1,true)",[w])
    check((await client.query('SELECT FROM workspace_clock WHERE workspace_id=$1 AND tenant_id=$2 FOR UPDATE',
      [w,input.tenant_id])).rowCount===1)
    // Managed identities require their original repository authority and a
    // receipt. An offline replacement would strand the original actor.
    if (owner.rows[0].enrollment) {
      check((await client.query('SELECT FROM enrollment.repository WHERE workspace_id=$1',[w])).rowCount===0)
    }
    check((await client.query(`SELECT FROM project WHERE workspace_id=$1 AND project_id=$2
      AND NOT paused FOR UPDATE`,[w,p])).rowCount===1)

    const args=[w,p,a,consumer,previous]
    let role='worker'
    if (operation==='issue_worker') {
      // New actor only. Never reinterpret a revoked, restored or existing actor.
      check(!(await client.query('SELECT FROM session_grant WHERE workspace_id=$1 AND actor_id=$2 LIMIT 1',[w,a])).rowCount)
    } else {
      const prior=await client.query(`SELECT role_name FROM session_grant WHERE workspace_id=$1
        AND project_id=$2 AND actor_id=$3 AND consumer_id=$4 AND session_id=$5 AND revoked=$6 FOR UPDATE`,
        [...args,recovery])
      check(prior.rowCount===1)
      role=prior.rows[0].role_name
      if (recovery) {
        check(role==='coordinator')
        check(!(await client.query('SELECT FROM session_grant WHERE workspace_id=$1 AND NOT revoked LIMIT 1',[w])).rowCount)
        // Restored sessions stay revoked. Only an independently confirmed
        // new recovery session is issued. This never promotes the database.
      } else {
        check(!(await client.query(`SELECT FROM execution WHERE workspace_id=$1 AND session_id=$2
          AND closed_at IS NULL UNION ALL SELECT FROM invitation WHERE workspace_id=$1 AND session_id=$2
          AND phase IN ('acked','admitted') LIMIT 1`,[w,previous])).rowCount)
        check((await client.query(`UPDATE session_grant SET revoked=true
          WHERE workspace_id=$1 AND session_id=$2 AND NOT revoked`,[w,previous])).rowCount===1)
      }
    }
    const sessionId=id()
    const result=await client.query(`INSERT INTO session_grant
      (workspace_id,project_id,actor_id,consumer_id,session_id,role_name,token_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+$8::integer*interval '1 second')
      RETURNING session_id,role_name,expires_at`,
      [w,p,a,consumer,sessionId,role,input.token_hash,input.ttl_seconds])
    check(result.rowCount===1)
    await client.query('COMMIT')
    return result.rows[0] as {session_id:string;role_name:string;expires_at:Date}
  } catch {
    // Do not surface driver diagnostics, SQL text or input data to the launcher.
    await client.query('ROLLBACK').catch(()=>undefined)
    throw new Error('Offline session not confirmed. Reconcile before retrying.')
  }
}
