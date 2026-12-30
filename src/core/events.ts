import { id, identifier, requireThat, valid } from './contract.ts'
import { one, type Session } from '../storage/session.ts'
import { readOfflineEvents } from './offline-events.ts'

type Category='task'|'review'|'resource'|'dependency'|'blocker'|'security'|'contact'
type Priority='normal'|'high'|'critical'
const types=new Map<string,[Category,Priority]>()
function classify(category:Category,priority:Priority,names:string[]) {
  for (const name of names) types.set(name,[category,priority])
}
classify('task','normal',['task.create_task','task.accept_proposal','task.checkpoint','task.finish'])
classify('task','high',['task.assign','task.reserve_next','task.ack_offer','task.admit','task.retire_invitation',
  'task.offer_handoff','task.decline_handoff'])
classify('resource','high',['task.claim','task.release','task.renew','task.accept_handoff','task.settle_expired',
  'resource.acquired','resource.released','resource.slot_free'])
classify('review','high',['review.requested','review.accepted','review.rejected'])
classify('dependency','high',['dependency.resolved','dependency.blocked'])
classify('blocker','high',['task.block','blocker.cleared','alert.raised'])
classify('security','critical',['security.alert','security.revoked','security.scope_changed'])
classify('contact','normal',['contact.queued','contact.received'])

// Classifying a reference cannot enable an unsupported command. A stream
// consumer must load the current authoritative record before acting.
export function classifyEvent(kind:string) {
  const match=types.get(kind)
  requireThat(match,503,'unavailable')
  return {category:match[0],priority:match[1]}
}
export async function readEvents(s:Session,query:string,critical=false) {
  requireThat(!critical || s.role_name==='coordinator',403,'forbidden')
  const params=new URLSearchParams(query)
  const key=params.get('after')
  const limit=params.get('limit')??'50'
  valid(params.size===Number(params.has('after'))+Number(params.has('limit')) &&
    (key===null || identifier.test(key)) && /^[1-9]\d?$|^100$/.test(limit))
  const {client,workspace_id:w,project_id:p,session_id:sid,consumer_id,grant_revision}=s
  const scope=[w,p,sid,consumer_id,grant_revision]
  let after='0',deferred:string[]=[]
  if (key) {
    // Capture both parts of the cursor in one scoped read. Extract as text
    // inside PostgreSQL so JSON decoding never rounds bigint positions.
    // Before migration 011 the absent key yields an empty array.
    const row=await one(client,`SELECT stream_seq,
      ARRAY(SELECT jsonb_array_elements_text(to_jsonb(p)->'deferred')) AS deferred FROM event_position p
      WHERE workspace_id=$1 AND project_id=$2 AND session_id=$3 AND consumer_id=$4
        AND grant_revision=$5 AND cursor_id=$6 AND expires_at>clock_timestamp()`,[...scope,key])
    requireThat(row && typeof row.stream_seq==='string' && /^(0|[1-9][0-9]{0,18})$/.test(row.stream_seq) &&
      BigInt(row.stream_seq)<=9223372036854775807n && Array.isArray(row.deferred),410,'cursor_expired')
    after=row.stream_seq
    deferred=row.deferred
  }
  // Even an empty result or a critical hint needs the final caller check.
  s.recheckEventVisibility=async()=>{}
  if (critical) {
    const {rows}=await client.query(`SELECT o.event_id,e.kind,e.task_id AS entity_id,e.recorded_at
      FROM outbox o JOIN ledger_event e ON e.workspace_id=o.workspace_id AND e.event_id=o.ledger_source
      WHERE o.workspace_id=$1 AND e.project_id=$2 AND o.stream_seq>$3 AND o.destination='internal'
        AND e.kind IN ('security.alert','security.revoked','security.scope_changed')
      ORDER BY o.stream_seq DESC LIMIT $4`,[w,p,after,Math.min(10,Number(limit))])
    // Keep internal query columns out of hints even if the projection grows.
    return {hints:rows.map(({event_id,kind,entity_id,recorded_at})=>{
      const classification=classifyEvent(kind)
      requireThat(classification.category==='security',503,'unavailable')
      return {version:1,event_id,kind,entity_id,recorded_at,...classification}
    })}
  }
  // A position from before the option was switched off still owes events.
  if (s.offline || deferred.length) return readOfflineEvents(s,key,after,Number(limit),classifyEvent,deferred)
  const projection=`SELECT o.stream_seq,o.event_id,coalesce(o.contact_kind,e.kind) AS kind,
      coalesce(o.contact_message,e.task_id) AS entity_id,coalesce(e.recorded_at,o.available_at) AS recorded_at,
      m.expires_at,me.valid_until AS my_deadline,peer.valid_until AS peer_deadline
    FROM outbox o
    LEFT JOIN ledger_event e ON e.workspace_id=o.workspace_id AND e.event_id=o.ledger_source AND e.project_id=$2
    LEFT JOIN private_message m ON m.workspace_id=o.workspace_id AND m.project_id=$2
      AND o.contact_project=m.project_id AND m.message_id=o.contact_message
    LEFT JOIN live_contact me ON me.workspace_id=m.workspace_id AND me.project_id=m.project_id AND me.session_id=$3
      AND me.address=CASE WHEN o.contact_kind='contact.queued' THEN m.recipient ELSE m.sender END
    LEFT JOIN live_contact peer ON peer.workspace_id=m.workspace_id AND peer.project_id=m.project_id
      AND peer.address=CASE WHEN o.contact_kind='contact.queued' THEN m.sender ELSE m.recipient END
    WHERE o.workspace_id=$1 AND o.stream_seq>$4 AND o.destination='internal' AND
      ((e.event_id IS NOT NULL AND e.kind NOT LIKE 'contact.%'
        AND (e.kind NOT LIKE 'security.%' OR $6='coordinator'))
       OR (me.address IS NOT NULL AND peer.address IS NOT NULL AND m.expires_at>clock_timestamp()
        AND (o.contact_kind='contact.received' OR EXISTS (
          SELECT FROM private_content b WHERE b.workspace_id=m.workspace_id AND b.project_id=m.project_id
            AND b.message_id=m.message_id))))
    `
  const order=' ORDER BY o.stream_seq LIMIT $5'
  // The two live_contact views expand into many joins. Bound the planner's
  // join search only for transactions that run this projection. COMMIT
  // clears both settings, so the delivery snapshot needs its own SET LOCAL.
  const planProjection=()=>client.query('SET LOCAL join_collapse_limit=1; SET LOCAL from_collapse_limit=1')
  await planProjection()
  const {rows}=await client.query(projection+order,[w,p,sid,after,Number(limit)+1,s.role_name])
  // Include the lookahead row: has_more is itself a visibility signal.
  // Reuse the same party, grant, content and expiry predicates, restricted
  // to the captured positions. Never substitute newly visible events.
  const privateRows=rows.filter(row=>row.kind.startsWith('contact.'))
  if (privateRows.length) {
    // A renewal during recheck must not extend the original lookahead authority.
    for (const row of privateRows) s.deadlines.push(row.expires_at,row.my_deadline,row.peer_deadline)
    s.recheckEventVisibility=async()=>{
      await planProjection()
      const {rows:current}=await client.query(projection+' AND o.stream_seq=ANY($7::bigint[])'+order,
        [w,p,sid,after,privateRows.length,s.role_name,privateRows.map(row=>row.stream_seq)])
      requireThat(current.length===privateRows.length && current.every((row,i)=>{
        const old=privateRows[i]
        return row.stream_seq===old.stream_seq && row.event_id===old.event_id &&
          row.kind===old.kind && row.entity_id===old.entity_id
      }),403,'forbidden')
      for (const row of current) s.deadlines.push(row.expires_at,row.my_deadline,row.peer_deadline)
    }
  }
  const more=rows.length>Number(limit)
  if (more) rows.pop()
  const events=rows.map(({event_id,kind,entity_id,recorded_at})=>{
    return {version:1,event_id,kind,...classifyEvent(kind),entity_id,recorded_at}
  })
  // Keep the last visible offset private. Never expose a foreign sequence,
  // count, message body, session ID or contact address to the transport.
  if (!rows.length && key) return {events,cursor:key,has_more:false}
  const cursor=id()
  await client.query(`INSERT INTO event_position(workspace_id,project_id,session_id,consumer_id,grant_revision,cursor_id,stream_seq)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[...scope,cursor,rows.at(-1)?.stream_seq??after])
  return {events,cursor,has_more:more}
}
