import { one, type Session } from '../storage/session.ts'
import { capacity, type Task } from '../storage/tasks.ts'
import { id, requireThat, type Command } from './contract.ts'
import { begin, future, member } from './attempts.ts'

// Invitations reserve a single sequential slot. No timer promotes or releases it.
export async function dispatch(s:Session,t:Task,c:Command,now:Date) {
  requireThat(t.state==='ready')
  const {input:i,operation:op} = c
  const w = s.workspace_id
  const pending = await one(s.client,`SELECT *,expires_at>clock_timestamp() AS current
    FROM invitation WHERE workspace_id=$1 AND task_id=$2 AND phase NOT IN ('claimed','retired') FOR UPDATE`,[w,t.task_id])

  if (!pending) {
    if (op==='claim') {
      requireThat(!i.invitation_id)
      return begin(s,t,i,now)
    }
    requireThat(op==='reserve_next' || op==='assign')
    await member(s,i.recipient_id)
    await capacity(s,i.recipient_id,t,false,op==='reserve_next')
    const ref = id()
    t.reason=i.reason
    t.next_actor_id=i.recipient_id
    t.next_check_at=future(i.expires_at,now)
    await s.client.query(`INSERT INTO invitation
      (workspace_id,task_id,invitation_id,recipient_id,phase,expires_at,grant_revision)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[w,t.task_id,ref,i.recipient_id,
      op==='reserve_next'?'reserved':'offered',t.next_check_at,s.grant_revision])
    return ref
  }

  if (op==='retire_invitation') {
    requireThat(!pending.current && pending.invitation_id===i.invitation_id)
    requireThat(await one(s.client,`SELECT 1 FROM clearance WHERE workspace_id=$1 AND invitation_id=$2
      AND task_version=$3 AND evidence_id=$4 AND safe_to_retire
      AND observed_at BETWEEN $5 AND clock_timestamp() AND observed_at>clock_timestamp()-interval '5 minutes'`,
      [w,i.invitation_id,t.version,i.evidence_id,pending.expires_at]))
    await s.client.query("UPDATE invitation SET phase='retired' WHERE workspace_id=$1 AND invitation_id=$2",
      [w,i.invitation_id])
    t.next_actor_id=t.next_check_at=null
    return i.invitation_id
  }
  requireThat(pending.current && pending.grant_revision===s.grant_revision)
  s.deadlines.push(pending.expires_at)
  const ref = pending.invitation_id as string
  const args = [w,ref]
  if (op==='assign') {
    requireThat(pending.phase==='reserved' && pending.recipient_id===i.recipient_id)
    await member(s,i.recipient_id)
    await capacity(s,i.recipient_id,t)
    t.next_check_at=future(i.expires_at,now)
    t.reason=i.reason
    await s.client.query("UPDATE invitation SET phase='offered',expires_at=$3 WHERE workspace_id=$1 AND invitation_id=$2",
      [...args,t.next_check_at])
  } else if (op==='ack_offer') {
    requireThat(pending.phase==='offered' && pending.recipient_id===s.actor_id && i.invitation_id===ref)
    // Coordinator-selected NEXT offers are pinned before ACK. Direct
    // offers still bind on the first authenticated recipient ACK.
    requireThat(pending.session_id===null || pending.session_id===s.session_id,403,'forbidden')
    await capacity(s,s.actor_id,t)
    await s.client.query("UPDATE invitation SET phase='acked',session_id=$3,acked_at=clock_timestamp() WHERE workspace_id=$1 AND invitation_id=$2",
      [...args,s.session_id])
  } else if (op==='admit') {
    requireThat(pending.phase==='acked' && i.invitation_id===ref)
    await member(s,pending.recipient_id,true,pending.session_id)
    await capacity(s,pending.recipient_id,t)
    requireThat(await one(s.client,`SELECT 1 FROM admission_proof WHERE workspace_id=$1 AND invitation_id=$2
      AND session_id=$3 AND evidence_id=$4 AND observed_at BETWEEN (SELECT acked_at FROM invitation
        WHERE workspace_id=$1 AND invitation_id=$2) AND clock_timestamp()`,
      [...args,pending.session_id,i.evidence_id]))
    await s.client.query("UPDATE invitation SET phase='admitted',evidence_id=$3 WHERE workspace_id=$1 AND invitation_id=$2",
      [...args,i.evidence_id])
  } else {
    requireThat(op==='claim' && pending.phase==='admitted' && pending.recipient_id===s.actor_id &&
      pending.session_id===s.session_id && i.invitation_id===ref)
    await s.client.query("UPDATE invitation SET phase='claimed' WHERE workspace_id=$1 AND invitation_id=$2",args)
    return begin(s,t,i,now)
  }
  return ref
}
