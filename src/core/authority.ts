import { one, type Session } from '../storage/session.ts'
import type { Task } from '../storage/tasks.ts'
import { requireThat, type Command } from './contract.ts'

// Re-read the exact granting records after all writes, including the outbox.
// The original attempt/offer may have just been closed by this transaction.
// It still must have been authorized all the way through that transition.
export async function recheckAuthority(s:Session,t:Task,c:Command,ref:string) {
  const {client,workspace_id:w,project_id:p,session_id:sid}=s
  const {operation:op,input:i}=c
  if (t.expires_at) {
    // Renewal must not replace its own precondition with the new deadline.
    s.deadlines.push(t.expires_at)
    // Source-only updates do not fire the execution consistency triggers.
    // Check the original resource after the outbox and deferred checks.
    // Block and release close this attempt. Decline is authenticated as
    // the recipient, but the original sender still owns the open attempt.
    const closed=op==='release' || op==='block'
    const checkSource=closed || op==='checkpoint' || op==='renew' || op==='offer_handoff' || op==='decline_handoff'
    const senderActor=op==='decline_handoff'?t.next_actor_id:s.actor_id
    const state=op==='release'?'ready':op==='block'?'blocked':'active'
    const source=checkSource?` AND e.fence=$7 AND e.actor_id=$8 AND EXISTS (
      SELECT FROM task t JOIN source_item src USING(workspace_id,project_id,source_id,request_key)
      JOIN resource_hold h ON h.workspace_id=t.workspace_id AND h.attempt_id=e.attempt_id
      WHERE t.workspace_id=e.workspace_id AND t.project_id=e.project_id AND t.task_id=e.task_id
        AND t.version=$9 AND t.fence=e.fence AND t.policy_revision=$10
        AND src.eligible AND src.resource_id=$11 AND h.resource_id=src.resource_id
        AND t.state=$12 AND (e.closed_at IS NOT NULL)=$13 AND (h.released_at IS NOT NULL)=$13)`:''
    const sender=await one(client,`SELECT g.expires_at FROM session_grant g
      JOIN execution e USING(workspace_id,project_id,actor_id,session_id)
      WHERE e.workspace_id=$1 AND e.project_id=$2 AND e.task_id=$3 AND e.attempt_id=$4
        AND g.session_id=$5 AND NOT g.revoked AND g.role_name='worker' AND e.grant_revision=$6${source}`,
      [w,p,t.task_id,t.attempt_id,t.owner_session,s.grant_revision,
        ...(checkSource?[t.fence,senderActor,t.version,s.policy_revision,t.resource_id,state,closed]:[])])
    requireThat(sender,403,'forbidden')
    s.deadlines.push(sender.expires_at)
  }
  if (op==='reserve_next' || op==='assign' || op==='offer_handoff') {
    s.deadlines.push(new Date(i.expires_at))
    const worker=await one(client,`SELECT expires_at FROM session_grant WHERE workspace_id=$1
      AND project_id=$2 AND actor_id=$3 AND role_name='worker' AND NOT revoked
      ORDER BY expires_at DESC LIMIT 1`,[w,p,i.recipient_id])
    requireThat(worker,403,'forbidden')
    s.deadlines.push(worker.expires_at)
  }
  if (op==='ack_offer' || op==='admit' || (op==='claim' && i.invitation_id)) {
    const phase=op==='ack_offer'?'acked':op==='admit'?'admitted':'claimed'
    const grant=await one(client,`SELECT i.expires_at,g.expires_at AS worker_expires
      FROM invitation i JOIN session_grant g USING(workspace_id,session_id)
      WHERE i.workspace_id=$1 AND g.project_id=$2 AND i.task_id=$3 AND i.invitation_id=$4
        AND i.phase=$5 AND i.grant_revision=$6 AND g.actor_id=i.recipient_id
        AND g.role_name='worker' AND NOT g.revoked AND ($7::text IS NULL OR g.session_id=$7)
        AND (i.phase='acked' OR EXISTS (
          SELECT FROM admission_proof a WHERE a.workspace_id=i.workspace_id AND a.invitation_id=i.invitation_id
          AND a.session_id=i.session_id AND a.evidence_id=i.evidence_id AND a.observed_at>=i.acked_at))`,
      [w,p,t.task_id,i.invitation_id,phase,s.grant_revision,op==='admit'?null:sid])
    requireThat(grant,403,'forbidden')
    s.deadlines.push(grant.expires_at,grant.worker_expires)
  }
  if (op==='accept_handoff' || op==='decline_handoff') {
    const offer=await one(client,`SELECT expires_at FROM offer WHERE workspace_id=$1 AND task_id=$2
      AND attempt_id=$3 AND offer_id=$4 AND recipient_id=$5 AND closed_at IS NOT NULL`,
      [w,t.task_id,t.attempt_id,i.offer_id,s.actor_id])
    requireThat(offer,403,'forbidden')
    s.deadlines.push(offer.expires_at)
    if (op==='accept_handoff') {
      const access=await one(client,`SELECT a.expires_at FROM access_receipt a
        JOIN offer o USING(workspace_id,offer_id,bundle_id)
        JOIN bundle b USING(workspace_id,bundle_id)
        WHERE a.workspace_id=$1 AND a.access_receipt_id=$2 AND a.session_id=$3
          AND o.offer_id=$4 AND b.task_id=$5 AND b.checkpoint_id=$6 AND b.accessible`,
        [w,i.access_receipt_id,sid,i.offer_id,t.task_id,t.checkpoint_id])
      requireThat(access,403,'forbidden')
      s.deadlines.push(access.expires_at)
    }
  }
  if (op==='claim' || op==='accept_handoff') {
    const acquired=await one(client,`SELECT e.expires_at FROM execution e JOIN task t
      USING(workspace_id,project_id,task_id) JOIN source_item src
      USING(workspace_id,project_id,source_id,request_key)
      WHERE e.workspace_id=$1 AND e.project_id=$2 AND e.attempt_id=$3 AND e.session_id=$4
      AND e.task_id=$5 AND e.closed_at IS NULL AND src.eligible AND src.resource_id=$6`,
      [w,p,ref,sid,t.task_id,t.resource_id])
    requireThat(acquired,403,'forbidden')
    s.deadlines.push(acquired.expires_at)
  }
}
