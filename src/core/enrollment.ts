import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { canonical, digest, id, identifier, Problem, requireThat, valid } from './contract.ts'
import { one, type Session } from '../storage/session.ts'

export interface EnrollmentRequest {
  observed_origin:string
  checkout_binding:string
  operation_id:string
  token_sha256:string
  ttl_seconds:number
  mode:'create_or_join'
}
interface Principal { host_id:string; actor_id:string; consumer_id:string }
export interface RepositoryProof extends Principal {
  proof_id:string; tenant_id:string; provider_instance_id:string
  registration_id:string; installation_id:string; account_id:string; github_user_id:string
  repository_id:string; canonical_repository:string; observed_origin:string; alias_verified:boolean
  checkout_binding:string; role:'observer'|'worker'; policy_revision:string; grant_revision:string
  authority_epoch:string; operation_id:string; operation_fingerprint:string; observed_at:string
  expires_at:string; project_key:readonly string[]
}
type CoordinatorProof=Omit<RepositoryProof,'role'> & {role:'coordinator'}
type Proof=RepositoryProof|CoordinatorProof
export interface Enrollment<P extends Proof=RepositoryProof> {
  pool:Pool
  authority:{
    resolveAuthorizedRepository(p:Principal,r:EnrollmentRequest):Promise<P|null>
    revalidate(proof:P,p:Principal,r:EnrollmentRequest):Promise<boolean>
    isCurrent(proof:P):boolean
  }
}
function allowed(value:unknown):asserts value { requireThat(value,403,'forbidden') }
const plain=(v:unknown,min:number,max:number)=>typeof v==='string' && v.length>=min &&
  v.length<=max && !/[\s\u0000-\u001f\u007f]/u.test(v)
export function enrollmentRequest(input:unknown):EnrollmentRequest {
  const r=input as EnrollmentRequest
  valid(r && typeof r==='object' && !Array.isArray(r) && Object.keys(r).length===6 &&
    r.mode==='create_or_join' && plain(r.observed_origin,1,512) && plain(r.checkout_binding,16,256) &&
    typeof r.operation_id==='string' && /^[A-Za-z0-9_-]{16,128}$/.test(r.operation_id) &&
    typeof r.token_sha256==='string' && /^[a-f0-9]{64}$/.test(r.token_sha256) &&
    Number.isInteger(r.ttl_seconds) && r.ttl_seconds>=60 && r.ttl_seconds<=3600)
  return Object.freeze({...r})
}
export function checkProof(h:QueryResultRow,r:EnrollmentRequest,proof:Proof,operator:boolean) {
  for (const field of ['host_id','actor_id','consumer_id','tenant_id','provider_instance_id','registration_id',
      'installation_id','account_id','github_user_id','policy_revision','grant_revision','authority_epoch'] as const) {
    allowed(plain(proof[field],1,256) && proof[field]===h[field])
  }
  for (const field of ['host_id','actor_id','consumer_id','tenant_id','policy_revision'] as const) {
    allowed(identifier.test(proof[field]))
  }
  allowed(/^[1-9]\d*$/.test(proof.authority_epoch) && /^[1-9]\d*$/.test(proof.grant_revision))
  allowed(plain(proof.repository_id,1,96) && /^[1-9]\d*$/.test(proof.repository_id) &&
    proof.role===h.role_name && (operator?proof.role==='coordinator':['worker','observer'].includes(proof.role)) &&
    proof.operation_id===r.operation_id && proof.checkout_binding===r.checkout_binding &&
    proof.observed_origin===r.observed_origin && typeof proof.alias_verified==='boolean' &&
    plain(proof.canonical_repository,1,512) && plain(proof.proof_id,1,256) &&
    plain(proof.operation_fingerprint,1,256) &&
    canonical(proof.project_key)===canonical([h.tenant_id,h.provider_instance_id,proof.repository_id]))
  const observed=Date.parse(proof.observed_at),expires=Date.parse(proof.expires_at)
  allowed(proof.observed_at.endsWith('Z') && proof.expires_at.endsWith('Z') &&
    observed<expires && expires-observed<=60000 && observed<=Date.now() && expires>Date.now())
}

export async function enroll(service:Enrollment,bearer:string,r:EnrollmentRequest) {
  return issue(service,bearer,r,false)
}

// Owner-side only. No HTTP route or enrollment role can issue this principal.
// Both the separate installation policy and trusted resolver must explicitly
// authorize the coordinator role for an existing repository.
export async function issueRepositoryCoordinator(service:Enrollment<CoordinatorProof>,bearer:string,input:EnrollmentRequest) {
  return issue(service,bearer,enrollmentRequest(input),true)
}

async function issue<P extends Proof>(service:Enrollment<P>,bearer:string,r:EnrollmentRequest,operator:boolean) {
  const {pool,authority}=service
  const hostQuery=`SELECT h.* FROM enrollment.host h WHERE host_hash=$1 AND enabled
    AND expires_at>clock_timestamp()`+(operator?` AND h.role_name='coordinator'
      AND current_user='ac_owner' AND current_setting('row_security')='on'
      AND NOT EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND
        (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb))
      AND (SELECT relowner FROM pg_class WHERE oid='commons.session_grant'::regclass)='ac_owner'::regrole`
      :` AND h.role_name IN ('observer','worker') AND current_user='ac_enroll'`)
  const hash=digest(bearer)
  allowed(r.token_sha256!==hash)
  const h=(await pool.query(hostQuery,[hash])).rows[0]
  requireThat(h,401,'unauthenticated')
  const principal=Object.freeze({host_id:h.host_id,actor_id:h.actor_id,consumer_id:h.consumer_id})
  const proof=await authority.resolveAuthorizedRepository(principal,r)
  allowed(proof)
  checkProof(h,r,proof,operator)
  allowed(await authority.revalidate(proof,principal,r)===true)
  // Provider I/O is complete. Any waits below must still leave a current,
  // authenticated observation at the final transaction check.
  const client=await pool.connect()
  let broken=false
  const lost=()=>{broken=true}
  client.on('error',lost)
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL search_path=commons,pg_catalog,pg_temp; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'")
    // Installation credentials, including those of other or retired actors,
    // stay outside the project session namespace.
    const locked=await one(client,hostQuery+` AND NOT EXISTS
      (SELECT FROM enrollment.host WHERE host_hash=$2) FOR UPDATE OF h`,[hash,r.token_sha256])
    allowed(locked)
    checkProof(locked,r,proof,operator)
    allowed(authority.isCurrent(proof)===true)
    const {result,recoveryDeadline}=await createOrJoin(client,locked,r,proof)
    await client.query('SET CONSTRAINTS ALL IMMEDIATE')
    if (recoveryDeadline && (await one(client,"SELECT to_regclass('commons.live_operator_evidence') AS audited",[]))?.audited) {
      // The new receipt already exists. Recheck this replacement's exact
      // approvals directly so they cannot count as completed history yet.
      const approval=await one(client,`SELECT count(*)=count(l.evidence_id) AND count(*)>0 AS confirmed
        FROM enrollment.recovery a
        LEFT JOIN commons.live_operator_evidence l ON l.workspace_id=a.workspace_id
          AND l.evidence_id=a.evidence_id AND l.action='approve_recovery'
          AND l.subject_id=a.operation_id AND l.target_session_id=a.previous_session_id
        WHERE a.workspace_id=$1 AND a.operation_id=$2 AND a.token_hash=$3`,
        [result.workspace_id,r.operation_id,r.token_sha256])
      allowed(approval?.confirmed)
    }
    const row=await one(client,`SELECT 1 FROM commons.repository_scope r
      JOIN commons.session_grant s USING(workspace_id,project_id,session_id,actor_id,consumer_id,role_name)
      WHERE r.workspace_id=$1 AND r.session_id=$2 AND r.live AND NOT s.revoked
      AND s.token_hash=$3 AND s.expires_at>clock_timestamp()
      AND clock_timestamp()>=$4::timestamptz AND clock_timestamp()<$5::timestamptz
      AND ($6::timestamptz IS NULL OR clock_timestamp()<$6::timestamptz)`,
      [result.workspace_id,result.session_id,r.token_sha256,proof.observed_at,proof.expires_at,recoveryDeadline])
    allowed(row && authority.isCurrent(proof)===true && Date.parse(proof.expires_at)>Date.now())
    requireThat(!broken,503,'unavailable')
    await client.query('COMMIT')
    return result
  } catch (error) {
    if (!broken) try { await client.query('ROLLBACK') } catch { broken=true }
    if ((error as {code?:string})?.code==='23505') throw new Problem(409,'key_reused')
    throw error
  } finally {
    client.off('error',lost)
    client.release(broken)
  }
}

// Recovery is explicit for every unresolved revocation. A previously approved
// replacement counts as history only if its exact receipt committed.
async function recovery(client:PoolClient,w:string,p:Proof,r:EnrollmentRequest) {
  const revoked=await one(client,`SELECT 1 FROM session_grant
    WHERE workspace_id=$1 AND actor_id=$2 AND revoked LIMIT 1`,[w,p.actor_id])
  if (!revoked) return null
  const schema=await one(client,`SELECT to_regclass('enrollment.recovery') AS installed,
    to_regclass('commons.live_operator_evidence') AS audited`,[])
  requireThat(schema?.installed,409,'capacity_conflict')
  // Keep consumed approvals as history. Only unconsumed approvals require
  // a currently authorized independent reviewer at the replacement boundary.
  const deadline=schema.audited?`(SELECT least(a.valid_until,l.valid_until)
    FROM commons.live_operator_evidence l WHERE l.workspace_id=a.workspace_id
      AND l.evidence_id=a.evidence_id AND l.action='approve_recovery'
      AND l.subject_id=a.operation_id AND l.target_session_id=a.previous_session_id)`:'a.valid_until'
  const check=await one(client,`SELECT bool_and(done OR until IS NOT NULL) AS approved,
      min(until) FILTER (WHERE NOT done) AS deadline
    FROM (
      SELECT s.session_id,bool_or(n.session_id IS NOT NULL) AS done,
        max(${deadline}) FILTER (WHERE a.operation_id=$4 AND a.token_hash=$5
          AND a.authority_epoch=$6 AND a.approved_at<=clock_timestamp()
          AND a.valid_until>clock_timestamp()) AS until
      FROM session_grant s
      LEFT JOIN enrollment.receipt c ON c.workspace_id=s.workspace_id AND c.session_id=s.session_id
        AND c.host_id=$3 AND c.actor_id=s.actor_id AND c.role_name=$7 AND c.consumer_id=$8
      LEFT JOIN enrollment.recovery a ON a.workspace_id=c.workspace_id AND a.previous_session_id=c.session_id
      LEFT JOIN enrollment.receipt n ON n.host_id=c.host_id AND n.actor_id=c.actor_id
        AND n.binding_id=c.binding_id AND n.operation_id=a.operation_id AND n.token_hash=a.token_hash
        AND n.authority_epoch=a.authority_epoch
      WHERE s.workspace_id=$1 AND s.actor_id=$2 AND s.revoked GROUP BY s.session_id
    ) AS outstanding`,[w,p.actor_id,p.host_id,r.operation_id,r.token_sha256,p.authority_epoch,p.role,p.consumer_id])
  requireThat(check?.approved,409,'capacity_conflict')
  return check.deadline as Date|null
}

async function createOrJoin(client:PoolClient,h:QueryResultRow,r:EnrollmentRequest,p:Proof) {
  const key=[p.tenant_id,p.provider_instance_id,p.repository_id]
  const op=[p.host_id,p.actor_id,p.operation_id]
  const signature=digest(canonical([r,key,p.consumer_id,p.registration_id,p.installation_id,p.account_id,
    p.github_user_id,p.role,p.policy_revision,p.grant_revision,p.authority_epoch,p.operation_fingerprint]))
  const old=await one(client,`SELECT * FROM enrollment.receipt WHERE host_id=$1 AND actor_id=$2 AND operation_id=$3`,op)
  if (old) requireThat(old.fingerprint===signature,409,'key_reused')

  const inserted=await client.query(`INSERT INTO enrollment.repository
    (tenant_id,provider_instance_id,repository_id,binding_id,workspace_id,project_id,
      registration_id,installation_id,account_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT DO NOTHING`,
    [...key,id(),id(),id(),p.registration_id,p.installation_id,p.account_id])
  if (p.role==='coordinator') allowed(!inserted.rowCount)
  const repo=await one(client,`SELECT * FROM enrollment.repository WHERE tenant_id=$1 AND provider_instance_id=$2
    AND repository_id=$3 AND enabled FOR UPDATE`,key)
  allowed(repo && repo.registration_id===p.registration_id && repo.installation_id===p.installation_id &&
    repo.account_id===p.account_id && (!old || old.binding_id===repo.binding_id))
  const {workspace_id:w,project_id:project,binding_id:binding}=repo
  // 003/004 used the initial host's revision for the project. Migration
  // 005 retains that fence and separates it from each actor's grant.
  const projectRevision=repo.project_revision??p.grant_revision
  await client.query("SELECT set_config('app.workspace_id',$1,true)",[w])
  if (inserted.rowCount) {
    await client.query('INSERT INTO workspace_clock(workspace_id,tenant_id) VALUES($1,$2)',[w,p.tenant_id])
    await client.query(`INSERT INTO project(workspace_id,project_id,grant_revision,policy_revision,criteria)
      VALUES($1,$2,$3,$4,$5)`,[w,project,projectRevision,p.policy_revision,h.criteria])
  }
  allowed(await one(client,`SELECT FROM workspace_clock w JOIN project p USING(workspace_id)
    WHERE w.workspace_id=$1 AND w.tenant_id=$2 AND p.project_id=$3 AND NOT p.paused
    AND p.grant_revision=$4 AND p.policy_revision=$5 AND p.criteria=$6 FOR UPDATE OF w`,
    [w,p.tenant_id,project,projectRevision,p.policy_revision,h.criteria]))

  // Refresh only an enabled observation of the same epoch. A delayed replay
  // cannot undo revocation or move the last observed provider state backwards.
  const access=await client.query(`INSERT INTO enrollment.authorization AS a
    (binding_id,host_id,actor_id,authority_epoch,observed_at,valid_until,allowed)
    VALUES($1,$2,$3,$4,$5,$6,true) ON CONFLICT(binding_id,host_id,actor_id)
    DO UPDATE SET observed_at=greatest(a.observed_at,excluded.observed_at),
      valid_until=CASE WHEN a.observed_at>excluded.observed_at THEN a.valid_until ELSE excluded.valid_until END
    WHERE a.allowed AND a.authority_epoch=excluded.authority_epoch`,
    [binding,p.host_id,p.actor_id,p.authority_epoch,p.observed_at,p.expires_at])
  allowed(access.rowCount)
  let session=old?.session_id
  let recoveryDeadline:Date|null=null
  if (!old) {
    recoveryDeadline=await recovery(client,w,p,r)
    // Superseded receipts have no remaining RLS authority. Never overlook
    // an open execution or dispatch, even if its owner's epoch has changed.
    const prior=await one(client,`SELECT 1 FROM session_grant s WHERE workspace_id=$1 AND actor_id=$2
      AND NOT revoked AND expires_at>clock_timestamp() AND NOT EXISTS (
        SELECT FROM enrollment.receipt c WHERE c.workspace_id=s.workspace_id AND c.session_id=s.session_id
          AND c.actor_id=s.actor_id AND c.host_id=$3 AND c.binding_id=$4
          AND (c.authority_epoch::numeric<$5::numeric OR c.grant_revision<$6::bigint))
      UNION ALL SELECT 1 FROM execution WHERE workspace_id=$1 AND actor_id=$2 AND closed_at IS NULL
      UNION ALL SELECT 1 FROM invitation WHERE workspace_id=$1 AND recipient_id=$2 AND phase IN ('offered','acked','admitted')
      LIMIT 1`,[w,p.actor_id,p.host_id,binding,p.authority_epoch,p.grant_revision])
    requireThat(!prior,409,'capacity_conflict')
    session=id()
    await client.query(`INSERT INTO session_grant(workspace_id,project_id,actor_id,session_id,consumer_id,
      role_name,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,least($8::timestamptz,
      clock_timestamp()+$9::integer*interval '1 second'))`,
      [w,project,p.actor_id,session,p.consumer_id,p.role,r.token_sha256,h.expires_at,r.ttl_seconds])
    await client.query(`INSERT INTO enrollment.receipt(host_id,actor_id,operation_id,fingerprint,
      binding_id,workspace_id,project_id,session_id,consumer_id,role_name,token_hash,
      authority_epoch,policy_revision,grant_revision,created_workspace)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [...op,signature,binding,w,project,session,p.consumer_id,p.role,r.token_sha256,p.authority_epoch,
       p.policy_revision,p.grant_revision,!!inserted.rowCount])
  }
  return {result:await scopedIdentity(client,w,session),recoveryDeadline}
}

async function scopedIdentity(client:PoolClient,w:string,sid:string) {
  const row=await one(client,`SELECT r.tenant_id,r.provider_instance_id,r.repository_id,r.binding_id,
    s.workspace_id,s.project_id,s.actor_id,s.session_id,s.consumer_id,s.role_name AS role,
    r.policy_revision,r.grant_revision::text AS grant_revision,r.authority_epoch,s.expires_at
    FROM commons.session_grant s JOIN commons.repository_scope r
      USING(workspace_id,project_id,actor_id,session_id,consumer_id,role_name)
    WHERE s.workspace_id=$1 AND s.session_id=$2 AND r.live AND NOT s.revoked
      AND s.expires_at>clock_timestamp()`,[w,sid])
  allowed(row)
  return row
}
export async function identity(s:Session) {
  requireThat(!s.paused,409,'paused')
  return scopedIdentity(s.client,s.workspace_id,s.session_id)
}
