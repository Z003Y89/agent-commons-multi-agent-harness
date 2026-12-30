import { id, requireThat } from './contract.ts'
import type { Session } from '../storage/session.ts'

const maxHeld=2048

// The event feed of readEvents for hosts that enable offline delivery. A
// private event is held while a party's membership is unconfirmed, and later
// events go on. The cursor keeps the held positions, so each event still
// arrives after its party is confirmed again. A read never marks it received.
// Without the option only cursors that still hold positions come here. Then a
// party counts as confirmed only while it is connected.
export async function readOfflineEvents(s:Session,key:string|null,after:string,limit:number,
  classify:(kind:string)=>object,deferred:string[]) {
  const {client,workspace_id:w,project_id:p,session_id:sid,consumer_id,grant_revision}=s
  const scope=[w,p,sid,consumer_id,grant_revision]
  requireThat(deferred.length<=maxHeld &&
    deferred.every(v=>typeof v==='string' && /^[1-9][0-9]{0,18}$/.test(v) &&
      BigInt(v)<BigInt(after)) && new Set(deferred).size===deferred.length,410,'cursor_expired')
  const peers=s.offline ? 'contact_peer' : 'live_contact'
  const projection=`SELECT o.stream_seq,o.event_id,coalesce(o.contact_kind,e.kind) AS kind,
      coalesce(o.contact_message,e.task_id) AS entity_id,coalesce(e.recorded_at,o.available_at) AS recorded_at,
      m.expires_at,least(me.valid_until,own.valid_until) AS my_deadline,peer.valid_until AS peer_deadline,
      (o.contact_kind IS NOT NULL AND
       (me.address IS NULL OR own.address IS NULL OR peer.address IS NULL)) AS held
    FROM outbox o
    LEFT JOIN ledger_event e ON e.workspace_id=o.workspace_id AND e.event_id=o.ledger_source AND e.project_id=$2
    LEFT JOIN private_message m ON m.workspace_id=o.workspace_id AND m.project_id=$2
      AND o.contact_project=m.project_id AND m.message_id=o.contact_message
    LEFT JOIN live_contact me ON me.workspace_id=m.workspace_id AND me.project_id=m.project_id AND me.session_id=$3
      AND me.address=CASE WHEN o.contact_kind='contact.queued' THEN m.recipient ELSE m.sender END
    LEFT JOIN agent_contact audience ON audience.workspace_id=m.workspace_id AND audience.project_id=m.project_id
      AND audience.address=CASE WHEN o.contact_kind='contact.queued' THEN m.recipient ELSE m.sender END
      AND audience.revoked_at IS NULL AND EXISTS (
        SELECT FROM session_grant caller WHERE caller.workspace_id=m.workspace_id AND caller.project_id=m.project_id
          AND caller.session_id=$3 AND caller.actor_id=audience.actor_id AND caller.consumer_id=audience.consumer_id
          AND caller.role_name='worker' AND NOT caller.revoked AND caller.expires_at>clock_timestamp())
    LEFT JOIN ${peers} own ON own.workspace_id=me.workspace_id AND own.project_id=me.project_id
      AND own.address=me.address
    LEFT JOIN ${peers} peer ON peer.workspace_id=m.workspace_id AND peer.project_id=m.project_id
      AND peer.address=CASE WHEN o.contact_kind='contact.queued' THEN m.sender ELSE m.recipient END
    WHERE o.workspace_id=$1 AND o.destination='internal'
      AND (o.stream_seq>$4 OR o.stream_seq IN (SELECT unnest($7::bigint[]))) AND
      ((e.event_id IS NOT NULL AND e.kind NOT LIKE 'contact.%'
        AND (e.kind NOT LIKE 'security.%' OR $6='coordinator'))
       OR ($6='worker' AND audience.address IS NOT NULL AND m.expires_at>clock_timestamp()
        AND (o.contact_kind='contact.received' OR EXISTS (
          SELECT FROM private_content b WHERE b.workspace_id=m.workspace_id AND b.project_id=m.project_id
            AND b.message_id=m.message_id))))
    `
  const order=' ORDER BY o.stream_seq LIMIT $5'
  const plan=()=>client.query('SET LOCAL join_collapse_limit=1; SET LOCAL from_collapse_limit=1')
  const same=(a:any,b:any)=>a && !a.held===!b.held && a.stream_seq===b.stream_seq && a.event_id===b.event_id &&
    a.kind===b.kind && a.entity_id===b.entity_id
  const bound=(row:any)=>s.deadlines.push(row.expires_at,row.my_deadline,row.peer_deadline)
  const scan=async(count:number)=>(await client.query(projection+order,[w,p,sid,after,count,s.role_name,deferred])).rows

  // One row more than asked for shows whether there are more.
  const wanted=limit+1
  await plan()
  let candidates=await scan(wanted)
  if (candidates.length===wanted && candidates.some(row=>row.held)) {
    // Look past the held rows once, bounded. Keep the first deadlines, and
    // refuse the page if a row changed in between.
    const first=candidates
    candidates=await scan(wanted+maxHeld)
    for (const row of first) if (!row.held && row.kind.startsWith('contact.')) bound(row)
    requireThat(first.every((row,i)=>same(candidates[i],row)),403,'forbidden')
  }
  const rows=candidates.filter(row=>!row.held).slice(0,wanted)
  requireThat(rows.length===wanted || candidates.length<wanted+maxHeld,503,'unavailable')
  const privateRows=rows.filter(row=>row.kind.startsWith('contact.'))
  if (privateRows.length) {
    privateRows.forEach(bound)
    s.recheckEventVisibility=async()=>{
      await plan()
      // $4 and $7 keep only the captured positions. Nothing new is added.
      const {rows:current}=await client.query(projection+' AND o.stream_seq=ANY($7::bigint[])'+order,
        [w,p,sid,after,privateRows.length,s.role_name,privateRows.map(row=>row.stream_seq)])
      requireThat(current.length===privateRows.length && current.every((row,i)=>same(row,privateRows[i])),403,'forbidden')
      current.forEach(bound)
    }
  }
  const more=rows.length>limit
  if (more) rows.pop()
  const events=rows.map(({event_id,kind,entity_id,recorded_at})=>
    ({version:1,event_id,kind,...classify(kind),entity_id,recorded_at}))
  if (!rows.length && key) return {events,cursor:key,has_more:false}
  // The high-water mark never goes back, even when an older event was held
  // and arrives now. Only held rows before the last visible one are skipped.
  const stop=BigInt(rows.at(-1)?.stream_seq??after)
  const held=rows.length ? [
    ...candidates.filter(row=>row.held && BigInt(row.stream_seq)<stop).map(row=>row.stream_seq),
    ...deferred.filter(v=>BigInt(v)>stop)
  ] : []
  requireThat(held.length<=maxHeld,503,'unavailable')
  const cursor=id()
  await client.query(`INSERT INTO event_position(workspace_id,project_id,session_id,consumer_id,grant_revision,cursor_id,stream_seq,deferred)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::bigint[])`,[...scope,cursor,stop>BigInt(after)?stop.toString():after,held])
  return {events,cursor,has_more:more}
}
