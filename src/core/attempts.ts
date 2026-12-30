import { one, type Session } from '../storage/session.ts'
import { capacity, type Task } from '../storage/tasks.ts'
import { id, requireThat, type Command } from './contract.ts'

type Input = Command['input']
export async function member(s:Session,actor:string,worker=true,session:string|null=null) {
  const match = await one(s.client,`SELECT 1 FROM session_grant WHERE workspace_id=$1
    AND project_id=$2 AND actor_id=$3 AND NOT revoked AND expires_at>clock_timestamp()
    AND (NOT $4 OR role_name='worker') AND ($5::text IS NULL OR session_id=$5)`,
    [s.workspace_id,s.project_id,actor,worker,session])
  requireThat(match)
}
export function future(timestamp:string,now:Date) {
  const date = new Date(timestamp)
  requireThat(date>now)
  return date
}
export function owner(s:Session,t:Task,c:Command) {
  requireThat(t.state==='active' && t.live && t.owner_session===s.session_id &&
    Number(t.fence)===c.fence,409,'fence_expired')
}
export async function closeOffer(s:Session,t:Task) {
  await s.client.query(`UPDATE offer SET closed_at=clock_timestamp()
    WHERE workspace_id=$1 AND task_id=$2 AND closed_at IS NULL`,[s.workspace_id,t.task_id])
}
export async function finish(s:Session,t:Task) {
  await closeOffer(s,t)
  const args = [s.workspace_id,t.attempt_id]
  const closed = await s.client.query(`UPDATE execution SET closed_at=clock_timestamp()
    WHERE workspace_id=$1 AND attempt_id=$2 AND closed_at IS NULL AND expires_at>clock_timestamp()`,args)
  requireThat(closed.rowCount,409,'fence_expired')
  const hold = await s.client.query(`UPDATE resource_hold SET released_at=clock_timestamp()
    WHERE workspace_id=$1 AND attempt_id=$2 AND released_at IS NULL AND resource_id=$3`,[...args,t.resource_id])
  requireThat(hold.rowCount)
  t.next_actor_id = null
  t.next_check_at = t.eta_at = null
}
export async function begin(s:Session,t:Task,input:Input,now:Date,transfer=false) {
  await capacity(s,s.actor_id,t,transfer)
  if (transfer) await finish(s,t)
  const attempt = id()
  t.fence = String(BigInt(t.fence)+1n)
  t.state = 'active'
  t.next_actor_id = s.actor_id
  t.next_check_at = future(input.next_check_at,now)
  t.eta_at = input.eta_at ? new Date(input.eta_at) : null
  const expires = new Date(now.getTime()+(input.lease_seconds??900)*1000)
  requireThat(t.next_check_at<=expires)
  await s.client.query(`INSERT INTO execution
    (workspace_id,project_id,task_id,attempt_id,actor_id,session_id,fence,expires_at,grant_revision)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [s.workspace_id,s.project_id,t.task_id,attempt,s.actor_id,s.session_id,t.fence,expires,s.grant_revision])
  await s.client.query('INSERT INTO resource_hold(workspace_id,attempt_id,resource_id) VALUES($1,$2,$3)',
    [s.workspace_id,attempt,t.resource_id])
  return attempt
}

export async function handoff(s:Session,t:Task,c:Command,now:Date) {
  const i = c.input
  const w = s.workspace_id
  if (c.operation==='offer_handoff') {
    owner(s,t,c)
    requireThat(i.recipient_id!==s.actor_id && i.checkpoint_id===t.checkpoint_id && t.checkpoint_fence===t.fence)
    await member(s,i.recipient_id)
    const expires = future(i.expires_at,now)
    requireThat(expires<=t.expires_at!)
    requireThat(await one(s.client,`SELECT 1 FROM bundle WHERE workspace_id=$1 AND bundle_id=$2
      AND task_id=$3 AND checkpoint_id=$4`,[w,i.bundle_id,t.task_id,i.checkpoint_id]))
    await closeOffer(s,t)
    const ref = id()
    await s.client.query(`INSERT INTO offer
      (workspace_id,offer_id,task_id,recipient_id,attempt_id,bundle_id,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[w,ref,t.task_id,i.recipient_id,t.attempt_id,i.bundle_id,expires])
    return ref
  }
  requireThat(t.live && t.state==='active',409,'fence_expired')
  const offer = await one(s.client,`SELECT * FROM offer WHERE workspace_id=$1 AND offer_id=$2
    AND task_id=$3 AND attempt_id=$4 AND recipient_id=$5 AND closed_at IS NULL
    AND expires_at>clock_timestamp() FOR UPDATE`,[w,i.offer_id,t.task_id,t.attempt_id,s.actor_id])
  requireThat(offer)
  if (c.operation==='decline_handoff') {
    await closeOffer(s,t)
    t.reason=i.reason
    return i.offer_id
  }
  requireThat(await one(s.client,`SELECT 1 FROM access_receipt a JOIN bundle b USING(workspace_id,bundle_id)
    WHERE a.workspace_id=$1 AND a.access_receipt_id=$2 AND a.session_id=$3 AND a.offer_id=$4
    AND a.bundle_id=$5 AND b.task_id=$6 AND b.checkpoint_id=$7 AND b.accessible
    AND a.expires_at>clock_timestamp()`,
    [w,i.access_receipt_id,s.session_id,i.offer_id,offer.bundle_id,t.task_id,t.checkpoint_id]))
  return begin(s,t,i,now,true)
}
