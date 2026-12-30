import { one, type Session } from '../storage/session.ts'
import { next, task, taskCounter, view } from '../storage/tasks.ts'
import { id, requireThat } from './contract.ts'

function binding(s:Session) {
  return [s.workspace_id,s.project_id,s.session_id,s.consumer_id,s.grant_revision]
}
async function cursor(s:Session,seq:string) {
  const key=id()
  await s.client.query(`INSERT INTO read_cursor
    (workspace_id,project_id,session_id,consumer_id,grant_revision,cursor_id,seq)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[...binding(s),key,seq])
  return key
}
async function position(s:Session,key:string) {
  const row=await one<{seq:string;renew:boolean}>(s.client,`SELECT seq,expires_at<clock_timestamp()+interval '15 days' AS renew FROM read_cursor WHERE workspace_id=$1 AND project_id=$2
    AND session_id=$3 AND consumer_id=$4 AND grant_revision=$5 AND cursor_id=$6
    AND expires_at>clock_timestamp()`,[...binding(s),key])
  requireThat(row,410,'cursor_expired')
  return row
}
export async function acknowledge(s:Session,key:string) {
  const {seq}=await position(s,key)
  await s.client.query(`INSERT INTO acknowledgment VALUES($1,$2,$3,$4)
    ON CONFLICT(workspace_id,session_id,consumer_id) DO UPDATE SET seq=greatest(acknowledgment.seq,excluded.seq)`,
    [s.workspace_id,s.session_id,s.consumer_id,seq])
  return null
}
// PostgreSQL bigint offsets must stay exact even beyond the JSON integer range.
function offset(value:unknown):value is string {
  return typeof value==='string' && /^(0|[1-9][0-9]{0,18})$/.test(value) &&
    BigInt(value)<=9223372036854775807n
}
export async function changes(s:Session,key:string,limit:number) {
  const {seq:after,renew}=await position(s,key)
  requireThat(offset(s.last_seq),503,'unavailable')
  const upper=BigInt(s.last_seq)
  requireThat(offset(after) && BigInt(after)<=upper,410,'cursor_expired')
  const {rows}=await s.client.query(`SELECT seq,event_id,kind,recorded_at,actor_id,task_id,task_version
    FROM ledger_event WHERE workspace_id=$1 AND project_id=$2 AND seq>$3 ORDER BY seq LIMIT $4`,
    [s.workspace_id,s.project_id,after,limit+1])
  // Include lookahead because it controls has_more. A scoped project may
  // skip workspace positions, but must never repeat, regress or pass the clock.
  let previous=BigInt(after)
  for (const {seq} of rows) {
    requireThat(offset(seq),503,'unavailable')
    const current=BigInt(seq)
    requireThat(current>previous && current<=upper,503,'unavailable')
    previous=current
  }
  const more=rows.length>limit
  if (more) rows.pop()
  // Asking again and again while nothing happens leaves no rows behind.
  if (!rows.length && !renew) return {events:[],cursor:key,has_more:false}
  const events=rows.map(e=>({
    event_id:e.event_id,kind:e.kind,schema_version:1,recorded_at:e.recorded_at,occurred_at:null,
    actor_id:e.actor_id,entity_id:e.task_id,entity_version:taskCounter(e.task_version),
    cause_id:e.event_id,summary:e.kind
  }))
  return {events,cursor:await cursor(s,more?rows.at(-1)!.seq:s.last_seq),has_more:more}
}
export async function brief(s:Session) {
  const args=[s.workspace_id,s.project_id,s.actor_id]
  const {rows:[{now}]}=await s.client.query('SELECT clock_timestamp() AS now')
  const active=await one(s.client,`SELECT task_id FROM execution WHERE workspace_id=$1 AND project_id=$2
    AND actor_id=$3 AND closed_at IS NULL`,args)
  const primary=active?await task(s,active.task_id):s.role_name==='worker'?await next(s):null
  const projected=primary?view(s,primary):null
  const notices=[]
  if (s.paused || (active && !projected?.active_fence)) notices.push({
    notice_id:id(),kind:'stop',reference_id:active?.task_id??s.project_id,at:now,
    summary:s.paused?'Project paused':'No live editing authority in this session'
  })
  // A scheduled check is informational. It never extends a lease or
  // overrides a stop. Compare with the same server time as the brief.
  if (projected?.next_check_at && projected.next_check_at<=now) notices.push({
    notice_id:id(),kind:'deadline',reference_id:projected.task_id,at:projected.next_check_at,
    summary:'Task check due'
  })
  if (primary?.progress && primary.checkpoint_id) notices.push({
    notice_id:id(),kind:'update',reference_id:primary.checkpoint_id,
    summary:Array.from(primary.progress).slice(0,500).join(''),at:primary.updated_at
  })
  // A project event may prompt every consumer to re-read. Only a worker
  // eligible for this notice should receive a wake hint for a pinned offer.
  const {rows}=s.paused || s.role_name!=='worker'?{rows:[]}:await s.client.query(`
    SELECT t.task_id,t.updated_at,i.invitation_id AS ref,i.phase,
      i.phase IN ('offered','acked') AND NOT EXISTS (
        SELECT FROM source_item src
        JOIN ledger_event e ON e.workspace_id=t.workspace_id AND e.project_id=t.project_id
          AND e.task_id=t.task_id AND e.task_version=t.version AND e.reference_id=i.invitation_id
          AND e.policy_revision=$6 AND e.kind=CASE WHEN i.phase='offered' THEN 'task.assign' ELSE 'task.ack_offer' END
        JOIN outbox o ON o.workspace_id=e.workspace_id AND o.event_id=e.event_id
          AND o.destination='internal' AND o.available_at<=clock_timestamp()
        WHERE src.workspace_id=t.workspace_id AND src.project_id=t.project_id
          AND src.source_id=t.source_id AND src.request_key=t.request_key AND src.eligible
          AND t.state='ready' AND t.policy_revision=$6
          AND (i.phase='offered' OR (i.session_id=$5 AND e.actor_id=$3 AND e.session_id=$5))
          AND NOT EXISTS (SELECT FROM resource_hold h WHERE h.workspace_id=t.workspace_id
            AND h.resource_id=src.resource_id AND h.released_at IS NULL)
          AND NOT EXISTS (SELECT FROM execution x WHERE x.workspace_id=t.workspace_id
            AND x.actor_id=$3 AND x.closed_at IS NULL)
      ) AS blocked
    FROM invitation i JOIN task t USING(workspace_id,task_id)
    WHERE i.workspace_id=$1 AND t.project_id=$2 AND i.recipient_id=$3 AND i.phase NOT IN ('claimed','retired')
      AND i.expires_at>clock_timestamp() AND i.grant_revision=$4
      AND (i.session_id IS NULL OR i.session_id=$5)
    UNION ALL
    SELECT t.task_id,t.updated_at,o.offer_id,'handoff',false FROM offer o JOIN task t USING(workspace_id,task_id)
    WHERE o.workspace_id=$1 AND t.project_id=$2 AND o.recipient_id=$3
      AND o.closed_at IS NULL AND o.expires_at>clock_timestamp()
    ORDER BY updated_at DESC LIMIT 99`,[...args,s.grant_revision,s.session_id,s.policy_revision])
  // Keep the 99-row lookahead and respect the 100-notice cap.
  const offerLimit=Math.min(98,100-notices.length)
  const partial=rows.length>offerLimit
  for (const row of rows.slice(0,offerLimit)) {
    // Keep an idle supervisor waiting for a project change. Never instruct
    // a worker to stop a different live attempt because an offer is blocked.
    const kind=row.blocked?(active?'conflict':'stop'):'offer'
    notices.push({notice_id:row.ref,kind,reference_id:row.task_id,at:row.updated_at,
      summary:row.blocked?'Offer unavailable. Recheck the current brief.':row.phase==='handoff'?'handoff '+row.ref+' (access receipt required to accept)':row.phase})
  }
  return {actor_id:s.actor_id,as_of:now,cursor:await cursor(s,s.last_seq),primary:projected,
    notices,must_fetch:[],coverage:partial?'partial':'current',can_execute:!!projected?.active_fence}
}
