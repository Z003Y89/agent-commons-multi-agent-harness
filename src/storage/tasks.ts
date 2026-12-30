import type { Pool } from 'pg'
import { one, type Session } from './session.ts'
import { requireThat } from '../core/contract.ts'

export interface Task {
  task_id:string; project_id:string; version:string; fence:string; state:string
  title:string; next_action:string; next_actor_id:string|null; next_check_at:Date|null
  eta_at:Date|null; ready_at:Date|null; updated_at:Date; reason:string|null
  checkpoint_fence:string|null; checkpoint_id:string|null; progress:string|null; artifact_id:string|null
  policy_revision:string|null; missing:string[]; eligible:boolean; resource_id:string
  attempt_id:string|null; owner_session:string|null; expires_at:Date|null; live:boolean
}

const scope = `FROM task t JOIN source_item s USING(workspace_id,project_id,source_id,request_key)
  LEFT JOIN execution e ON e.workspace_id=t.workspace_id AND e.task_id=t.task_id AND e.closed_at IS NULL
  LEFT JOIN session_grant g ON g.workspace_id=e.workspace_id AND g.session_id=e.session_id`
const projection = `SELECT t.*,s.resource_id,s.eligible,e.attempt_id,e.session_id AS owner_session,e.expires_at,
  (e.expires_at>clock_timestamp() AND g.expires_at>clock_timestamp() AND NOT g.revoked
   AND e.grant_revision=(SELECT grant_revision FROM project p WHERE p.workspace_id=t.workspace_id AND p.project_id=t.project_id)
   AND g.role_name='worker' AND e.fence=t.fence
   AND EXISTS (SELECT FROM resource_hold h WHERE h.workspace_id=e.workspace_id
     AND h.attempt_id=e.attempt_id AND h.resource_id=s.resource_id AND h.released_at IS NULL)) AS live `
const available = `NOT EXISTS (SELECT FROM resource_hold h WHERE h.workspace_id=t.workspace_id
  AND h.resource_id=s.resource_id AND h.released_at IS NULL)`

export async function task(s:Session,taskId:string,lock=false) {
  const result = await one<Task>(s.client,projection+scope+`
    WHERE t.workspace_id=$1 AND t.project_id=$2 AND t.task_id=$3`+(lock?' FOR UPDATE OF t':''),
    [s.workspace_id,s.project_id,taskId])
  requireThat(result,404,'not_found')
  return result
}
export function authorized(s:Session,t:Task) {
  return !s.paused && t.eligible && t.policy_revision===s.policy_revision
}
// PostgreSQL bigint arrives as decimal text. Only published task versions
// and visible active fences must fit the positive JSON safe integer range.
export function taskCounter(value:string) {
  requireThat(typeof value==='string' && /^[1-9][0-9]{0,15}$/.test(value),503,'unavailable')
  const counter=Number(value)
  requireThat(Number.isSafeInteger(counter),503,'unavailable')
  return counter
}
export function view(s:Session,t:Task) {
  // The live join checks the lease, not the task lifecycle. Never advertise
  // editing on an inactive task or without a representable server deadline.
  const own = authorized(s,t) && t.state==='active' && t.live===true &&
    t.owner_session===s.session_id && s.role_name==='worker' &&
    t.expires_at instanceof Date && Number.isFinite(t.expires_at.getTime())
  return {
    task_id:t.task_id,project_id:t.project_id,title:t.title,version:taskCounter(t.version),state:t.state,
    next_actor_id:t.next_actor_id,next_action:t.next_action,next_check_at:t.next_check_at,
    // Neither a checkpoint nor its artifact identifies a review subject.
    subject_id:null,policy_revision:t.policy_revision,missing:t.missing,updated_at:t.updated_at,
    active_fence:own?taskCounter(t.fence):null,lease_expires_at:own?t.expires_at:null
  }
}
// A dispatched worker may already be running even when its ACK is late.
// A reserved fallback alone does not displace a primary assignment.
const noOtherDispatch = `NOT EXISTS (
  SELECT FROM invitation d WHERE d.workspace_id=t.workspace_id AND d.recipient_id=$5
  AND d.task_id<>t.task_id AND d.phase IN ('offered','acked','admitted'))`
// Without this, all idle workers are shown the same task and all but one
// claim it in vain. A shown task is left out for the others for a moment. Only
// this process knows it. It is no lease, and a claim never looks at it.
const shownMs=5000
const forgetMs=60000
const shownLimit=256
const spare=8 // More than the pool answers at once, each of which may take one.
type Shown={session:string;version:string;until:number}
const shownTasks=new WeakMap<Pool,Map<string,Map<string,Shown>>>()
function shownTo(s:Session) {
  if (!s.pool) return new Map<string,Shown>()
  const projects=shownTasks.get(s.pool)??new Map<string,Map<string,Shown>>()
  shownTasks.set(s.pool,projects)
  const key=s.workspace_id+':'+s.project_id
  const tasks=projects.get(key)??new Map<string,Shown>()
  projects.set(key,tasks)
  return tasks
}
export async function next(s:Session) {
  requireThat(s.role_name==='worker',403,'forbidden')
  if (s.paused) return null
  const shown=shownTo(s)
  const others=()=>{
    const now=performance.now(),tasks=new Set<string>()
    for (const [task,entry] of shown) {
      if (entry.until+forgetMs<now) shown.delete(task)
      else if (entry.session!==s.session_id && entry.until>now) tasks.add(task)
    }
    return tasks
  }
  // Each condition is a value of the task's own row, so that PostgreSQL follows
  // the ready_queue index and stops at the limit. Joins made it read and sort
  // every ready task.
  const {rows}=await s.client.query<{task_id:string;version:string}>(`SELECT t.task_id,t.version FROM task t
    WHERE t.workspace_id=$1 AND t.project_id=$2 AND t.state='ready' AND t.policy_revision=$3
    AND (SELECT s.eligible AND ${available} FROM source_item s WHERE s.workspace_id=t.workspace_id
      AND s.project_id=t.project_id AND s.source_id=t.source_id AND s.request_key=t.request_key)
    AND coalesce((SELECT (i.recipient_id=$4 AND i.phase='admitted' AND i.session_id=$5
        AND i.expires_at>clock_timestamp() AND i.grant_revision=$6) IS TRUE
      FROM invitation i WHERE i.workspace_id=t.workspace_id AND i.task_id=t.task_id AND i.phase NOT IN ('claimed','retired')),true)
    AND t.task_id=ALL(ARRAY(SELECT d.task_id FROM invitation d WHERE d.workspace_id=$1 AND d.recipient_id=$4
      AND d.phase IN ('offered','acked','admitted')))
    AND NOT EXISTS (SELECT FROM execution WHERE workspace_id=$1 AND actor_id=$4 AND closed_at IS NULL)
    ORDER BY t.priority DESC,t.deadline ASC NULLS LAST,t.ready_at,t.task_id LIMIT $7`,
    [s.workspace_id,s.project_id,s.policy_revision,s.actor_id,s.session_id,s.grant_revision,
     Math.min(others().size+spare,shownLimit)])
  // Look again: another request may have been answered during the query.
  const taken=others()
  const chosen=rows.find(row=>!taken.has(row.task_id))??rows[0]
  if (!chosen) return null
  const now=performance.now()
  for (const [task,entry] of shown)
    if (entry.session===s.session_id && task!==chosen.task_id) entry.until=Math.min(entry.until,now)
  // Once for each version, whoever asks. Otherwise workers that never claim
  // could take turns and hide the most urgent task for good.
  if (shown.get(chosen.task_id)?.version!==chosen.version)
    shown.set(chosen.task_id,{session:s.session_id,version:chosen.version,until:now+shownMs})
  // Selection and projection can observe different committed task versions.
  // Compare the exact bigint strings before view() converts them to numbers.
  const current=await task(s,chosen.task_id)
  if (current.version!==chosen.version || current.state!=='ready' || !authorized(s,current)) return null
  return current
}
export async function capacity(s:Session,actorId:string,t:Task,transfer=false,allowBusy=false) {
  const ok = await one(s.client,`SELECT 1 ${scope} WHERE t.workspace_id=$1 AND t.task_id=$2
    AND ${noOtherDispatch} AND ($3::boolean OR ${available}) AND ($4::boolean OR NOT EXISTS
    (SELECT FROM execution WHERE workspace_id=$1 AND actor_id=$5 AND closed_at IS NULL))`,
    [s.workspace_id,t.task_id,transfer,allowBusy,actorId])
  requireThat(ok,409,'capacity_conflict')
}
