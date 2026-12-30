import { digest, requireThat, valid } from './contract.ts'
import { identity } from './enrollment.ts'
import { one, type Session } from '../storage/session.ts'

// Field order is the dispatch v1 fingerprint contract.
const ids=['tenant_id','provider_instance_id','repository_id','binding_id','workspace_id',
  'project_id','actor_id','consumer_id','session_id','policy_revision'] as const
const identityKeys=[...ids,'grant_revision','authority_epoch','expires_at','role'] as const
const fields=[...identityKeys,'fence','issued_at','deadline','launch_id','authorized'] as const
type Scope=Readonly<Record<typeof identityKeys[number],string> & {
  role:'worker';launch_id:string;fence:number;issued_at:number;deadline:number;authorized:true
}>
type Signal=Readonly<{version:1;kind:'session_open'|'check_in';launch_id:string;event_id:string;fence:number}>
// A trusted launcher journal must independently confirm the exact current
// observation. Never derive this result from caller-controlled data alone.
export interface StartupAuthority {
  observed(scope:Scope,signal:Signal):boolean
}
function exact(value:unknown,keys:readonly string[]) {
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k))
}
export function startupObservation(value:unknown,key:string) {
  valid(exact(value,['scope','signal']))
  const {scope:b,signal:e}=value as {scope:Scope;signal:Signal}
  valid(exact(b,fields) && exact(e,['version','kind','launch_id','event_id','fence']))
  valid(b.authorized===true && b.role==='worker' && e.version===1 &&
    (e.kind==='session_open' || e.kind==='check_in') && e.launch_id===b.launch_id && e.fence===b.fence)
  valid([...ids,'launch_id' as const].every(k=>typeof b[k]==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(b[k])) &&
    /^[1-9][0-9]{0,95}$/.test(b.repository_id) &&
    [b.grant_revision,b.authority_epoch].every(n=>typeof n==='string' && /^[1-9][0-9]{0,127}$/.test(n)) &&
    BigInt(b.grant_revision)<=9223372036854775807n &&
    [b.fence,b.issued_at,b.deadline].every(n=>Number.isSafeInteger(n) && n>0) &&
    typeof b.expires_at==='string' && b.issued_at<b.deadline && b.deadline<=Date.parse(b.expires_at))
  const fingerprint=digest(JSON.stringify(fields.map(k=>b[k])))
  valid(e.event_id===key && key==='startup_'+digest(JSON.stringify([1,fingerprint,e.kind])))
  return {scope:Object.freeze(b),signal:Object.freeze(e),fingerprint}
}

export async function startup(s:Session,input:unknown,key:string,authority:StartupAuthority) {
  requireThat(s.role_name==='worker',403,'forbidden')
  const {scope:b,signal:e,fingerprint}=startupObservation(input,key)
  const current=await identity(s)
  current.expires_at=current.expires_at.toISOString()
  requireThat(identityKeys.every(k=>current[k]===b[k]),403,'forbidden')
  const observed=()=>authority.observed(b,e)===true
  requireThat(observed(),403,'forbidden')
  const stream=[s.workspace_id,s.project_id,s.actor_id,s.consumer_id]
  const state=await one(s.client,`SELECT clock_timestamp() AS now,
    (SELECT max(launch_fence) FROM startup_receipt
     WHERE workspace_id=$1 AND project_id=$2 AND actor_id=$3 AND consumer_id=$4) AS latest`,stream)
  requireThat(state && state.now.getTime()>=b.issued_at && state.now.getTime()<b.deadline &&
    Number(state.latest)<=b.fence,409,'fence_expired')
  const {rows}=await s.client.query(`SELECT fingerprint,kind,event_id,recorded_at FROM startup_receipt
    WHERE workspace_id=$1 AND project_id=$2 AND actor_id=$3 AND consumer_id=$4
      AND (launch_fence=$5 OR launch_id=$6)`,[...stream,b.fence,b.launch_id])
  requireThat(rows.every(row=>row.fingerprint===fingerprint),409,'key_reused')
  requireThat(rows.every(row=>row.recorded_at<=state.now),409,'fence_expired')
  requireThat(e.kind==='session_open' || rows.some(row=>row.kind==='session_open'))
  const prior=rows.find(row=>row.kind===e.kind)
  requireThat(!prior || prior.event_id===key,409,'key_reused')
  const receipt=prior??await one(s.client,`INSERT INTO startup_receipt
    (workspace_id,project_id,actor_id,consumer_id,session_id,binding_id,launch_id,
     launch_fence,fingerprint,event_id,kind,issued_at,deadline)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING recorded_at`,
    [...stream,s.session_id,b.binding_id,b.launch_id,b.fence,fingerprint,key,e.kind,
      new Date(b.issued_at),new Date(b.deadline)])
  requireThat(receipt,503,'unavailable')
  s.deadlines.push(new Date(b.deadline))
  s.confirmObservation=at=>at>=receipt.recorded_at && observed()
  return {version:1,event_id:key,kind:e.kind,launch_id:b.launch_id,fence:b.fence,
    recorded_at:receipt.recorded_at,source:'core',admitted:false,first_evidence:null}
}
