import { recheckAuthority } from './authority.ts'
import { one, type Session } from '../storage/session.ts'
import { authorized, task, type Task } from '../storage/tasks.ts'
import { canonical, digest, id, Problem, requireThat, type Command } from './contract.ts'
import { closeOffer, finish, future, handoff, member, owner } from './attempts.ts'
import { dispatch } from './dispatch.ts'

const coordination = new Set(['create_task','accept_proposal','assign','reserve_next','admit','retire_invitation','settle_expired'])

// Expiry alone is never clearance. The evidence writer is separate from both
// the coordinator and the API. Preserve all history and the previous fence.
async function settle(s:Session,t:Task,c:Command,now:Date) {
  const w=s.workspace_id
  const {attempt_id:attempt,evidence_id:evidence}=c.input
  requireThat(t.state==='active' && t.expires_at && t.expires_at<=now &&
    t.attempt_id===attempt && Number(t.fence)===c.fence,409,'fence_expired')
  const installed=await one(s.client,"SELECT to_regclass('commons.execution_clearance') AS installed",[])
  requireThat(installed?.installed,404,'not_found')
  const proof=await one(s.client,`SELECT a.observed_at+interval '5 minutes' AS deadline
    FROM execution_clearance a JOIN execution e USING(workspace_id,attempt_id)
    JOIN repository_scope r ON r.workspace_id=e.workspace_id AND r.project_id=e.project_id
    WHERE a.workspace_id=$1 AND a.attempt_id=$2 AND a.evidence_id=$3 AND a.task_version=$4
      AND a.fence=$5 AND e.fence=a.fence AND a.resource_id=$6 AND e.task_id=$7
      AND e.closed_at IS NULL AND e.expires_at<=a.observed_at AND a.safe_to_retire
      AND a.observed_at<=clock_timestamp() AND a.observed_at>clock_timestamp()-interval '5 minutes'
      AND r.session_id=$8 AND r.role_name='coordinator' AND r.live`,
    [w,attempt,evidence,t.version,t.fence,t.resource_id,t.task_id,s.session_id])
  requireThat(proof)
  s.deadlines.push(proof.deadline)
  await checkSettlement(s,t,c)
  await closeOffer(s,t)
  const closed=await s.client.query(`UPDATE execution SET closed_at=clock_timestamp()
    WHERE workspace_id=$1 AND attempt_id=$2 AND closed_at IS NULL AND expires_at<=clock_timestamp()
      AND fence=$3 AND task_id=$4`,[w,attempt,t.fence,t.task_id])
  requireThat(closed.rowCount===1)
  const released=await s.client.query(`UPDATE resource_hold SET released_at=clock_timestamp()
    WHERE workspace_id=$1 AND attempt_id=$2 AND resource_id=$3 AND released_at IS NULL`,[w,attempt,t.resource_id])
  requireThat(released.rowCount===1)
  t.next_actor_id=t.next_check_at=t.eta_at=null
  t.state='ready'
  t.ready_at=now
  return attempt
}

async function checkSettlement(s:Session,t:Task,c:Command) {
  const schema=await one(s.client,"SELECT to_regclass('commons.live_operator_evidence') AS audited",[])
  if (!schema?.audited) return
  const audit=await one(s.client,`SELECT valid_until FROM commons.live_operator_evidence
    WHERE workspace_id=$1 AND evidence_id=$2 AND action='attest_stopped'
      AND subject_id=$3 AND target_session_id=$4`,
    [s.workspace_id,c.input.evidence_id,c.input.attempt_id,t.owner_session])
  requireThat(audit)
  s.deadlines.push(audit.valid_until)
}

async function create(s:Session,c:Command) {
  const i=c.input
  const args=[s.workspace_id,s.project_id,i.source_id,i.request_key]
  requireThat(await one(s.client,`SELECT 1 FROM source_item WHERE workspace_id=$1 AND project_id=$2
    AND source_id=$3 AND request_key=$4`,args),404,'not_found')
  const taskId=id()
  const row=await s.client.query(`INSERT INTO task
    (workspace_id,project_id,source_id,request_key,task_id,title,next_action,state)
    VALUES($1,$2,$3,$4,$5,$6,$7,'proposed') ON CONFLICT DO NOTHING`,[...args,taskId,i.title,i.next_action])
  requireThat(row.rowCount,409,'source_linked')
  return task(s,taskId)
}

async function change(s:Session,t:Task,c:Command,now:Date) {
  const i=c.input
  if (c.operation==='accept_proposal') {
    requireThat(t.state==='proposed' && t.eligible && i.policy_revision===s.policy_revision &&
      canonical(i.criteria)===canonical(s.criteria))
    t.state='ready'
    t.ready_at=now
    t.policy_revision=i.policy_revision
    t.missing=i.criteria
    return i.policy_revision
  }
  if (c.operation==='retire_invitation') return dispatch(s,t,c,now)
  requireThat(authorized(s,t))
  if (c.operation==='settle_expired') return settle(s,t,c,now)
  switch (c.operation) {
    case 'reserve_next': case 'assign': case 'ack_offer': case 'admit': case 'claim':
      return dispatch(s,t,c,now)
    case 'offer_handoff': case 'accept_handoff': case 'decline_handoff':
      return handoff(s,t,c,now)
  }
  owner(s,t,c)
  switch (c.operation) {
    case 'checkpoint':
      t.next_check_at=future(i.next_check_at,now)
      requireThat(t.next_check_at<=t.expires_at!)
      await closeOffer(s,t)
      t.progress=i.progress
      t.next_action=i.next_action
      t.eta_at=i.eta_at ? new Date(i.eta_at) : null
      t.artifact_id=i.artifact_id??null
      t.checkpoint_id=id()
      t.checkpoint_fence=t.fence
      return t.checkpoint_id
    case 'renew': {
      const expires=new Date(now.getTime()+(i.lease_seconds??900)*1000)
      requireThat(expires>t.expires_at!)
      const result=await s.client.query(`UPDATE execution SET expires_at=$3 WHERE workspace_id=$1
        AND attempt_id=$2 AND closed_at IS NULL AND expires_at>clock_timestamp()`,
        [s.workspace_id,t.attempt_id,expires])
      requireThat(result.rowCount,409,'fence_expired')
      return t.attempt_id!
    }
    case 'release':
      requireThat(t.checkpoint_id===i.checkpoint_id && t.checkpoint_fence===t.fence)
      await finish(s,t)
      t.state='ready'
      t.ready_at=now
      t.reason=i.reason
      return i.checkpoint_id
    case 'block':
      await member(s,i.unblocker_id,false)
      await finish(s,t)
      t.state='blocked'
      t.reason=i.reason
      t.next_actor_id=i.unblocker_id
      t.next_check_at=future(i.next_check_at,now)
      return id()
    default: throw new Problem(400,'invalid_request')
  }
}

async function save(s:Session,t:Task) {
  const row=await one(s.client,`UPDATE task SET version=version+1,fence=$4,state=$5,policy_revision=$6,
    missing=$7,next_actor_id=$8,next_action=$9,next_check_at=$10,checkpoint_id=$11,progress=$12,
    artifact_id=$13,reason=$14,ready_at=$15,eta_at=$16,checkpoint_fence=$17,updated_at=clock_timestamp()
    WHERE workspace_id=$1 AND task_id=$2 AND version=$3 RETURNING version,updated_at`,
    [s.workspace_id,t.task_id,t.version,t.fence,t.state,t.policy_revision,t.missing,t.next_actor_id,
     t.next_action,t.next_check_at,t.checkpoint_id,t.progress,t.artifact_id,t.reason,t.ready_at,t.eta_at,t.checkpoint_fence])
  requireThat(row,409,'version_conflict')
  t.version=row.version
  t.updated_at=row.updated_at
}

export async function execute(s:Session,c:Command,key:string) {
  const {client,workspace_id:w,project_id:p,actor_id:a,session_id:sid}=s
  requireThat(s.role_name===(coordination.has(c.operation)?'coordinator':'worker'),403,'forbidden')
  requireThat(!s.paused,409,'paused')
  const creating=c.operation==='create_task'
  if (creating) requireThat(c.input.project_id===p,404,'not_found')
  const existing=creating?null:await task(s,c.task_id,true)
  const fingerprint=digest(canonical([w,p,sid,s.grant_revision,c]))
  // The workspace lock serializes all writers. Receipts are immutable.
  const previous=await one(client,`SELECT fingerprint,result FROM command_receipt
    WHERE workspace_id=$1 AND actor_id=$2 AND idempotency_key=$3`,[w,a,key])
  if (previous) {
    requireThat(previous.fingerprint===fingerprint,409,'key_reused')
    return previous.result
  }
  const t=existing??await create(s,c)
  let ref=c.input.source_id
  if (existing) {
    if (Number(t.version)!==c.expected_version) throw new Problem(409,'version_conflict',Number(t.version))
    const {rows:[{now}]}=await client.query('SELECT clock_timestamp() AS now')
    ref=await change(s,t,c,now)
    await save(s,t)
  }
  const event=id()
  const receipt={event_id:event,task_id:t.task_id,version:Number(t.version),state:t.state,
    recorded_at:t.updated_at,reference_id:ref,missing:t.missing}
  await client.query(`WITH position AS (
      UPDATE workspace_clock SET last_seq=last_seq+1 WHERE workspace_id=$1 RETURNING last_seq)
    INSERT INTO ledger_event(workspace_id,project_id,seq,event_id,task_id,task_version,actor_id,session_id,
      kind,recorded_at,reference_id,policy_revision,evidence_id)
    SELECT $1,$2,last_seq,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 FROM position`,
    [w,p,event,t.task_id,t.version,a,sid,'task.'+c.operation,t.updated_at,ref,t.policy_revision,c.input.evidence_id??c.input.access_receipt_id??null])
  await client.query('INSERT INTO command_receipt VALUES($1,$2,$3,$4,$5,$6)',[w,a,key,fingerprint,event,receipt])
  await client.query('INSERT INTO outbox(workspace_id,event_id) VALUES($1,$2)',[w,event])
  // Flush deferred checks before the final authorization and server-clock sample.
  await client.query('SET CONSTRAINTS ALL IMMEDIATE')
  // Settlement uses independent clearance in place of the dead owner's
  // authority. The coordinator and the evidence deadline are checked by transact.
  if (existing && c.operation==='settle_expired') await checkSettlement(s,t,c)
  else if (existing) await recheckAuthority(s,t,c,ref)
  return receipt
}
