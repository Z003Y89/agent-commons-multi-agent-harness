import { randomBytes } from 'node:crypto'
import { canonical, digest, id, requireThat, valid } from './contract.ts'
import { one, type Session } from '../storage/session.ts'
import { identity } from './enrollment.ts'

const opaque=(prefix:string)=>prefix+randomBytes(16).toString('hex')
const address=(v:unknown)=>typeof v==='string' && /^ac_[a-f0-9]{32}$/.test(v)
const message=(v:unknown)=>typeof v==='string' && /^dm_[a-f0-9]{32}$/.test(v)
const exact=(v:unknown,keys:string[])=>!!v && typeof v==='object' && !Array.isArray(v)
  && Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k))
type Request={action:'enable'|'revoke';address:string;to:string;text:string;ttl_seconds:number;
  reply_to?:string;message_id:string}
export function contactInput(route:string,body:unknown,key:string) {
  const b=body as Request
  if (route==='me' || route==='messages') valid(/^[a-zA-Z0-9_-]{16,128}$/.test(key))
  if (route==='me') {
    valid((exact(b,['action']) && b.action==='enable') ||
      (exact(b,['action','address']) && b.action==='revoke' && address(b.address)))
  } else if (route==='resolve') valid(exact(b,['address']) && address(b.address))
  else if (route==='received') valid(exact(b,['message_id']) && message(b.message_id))
  else {
    valid(route==='messages' && (exact(b,['to','text','ttl_seconds']) ||
      (exact(b,['to','text','ttl_seconds','reply_to']) && message(b.reply_to))))
    valid(address(b.to) && Number.isSafeInteger(b.ttl_seconds) && b.ttl_seconds>=30 && b.ttl_seconds<=3600)
    valid(typeof b.text==='string' && b.text.trim().length>0 && Buffer.byteLength(b.text)<=2048 &&
      !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(b.text))
    // Defensive guard for common accidental disclosures. Never log the input.
    const normalized=b.text.normalize('NFKC')
    valid(!/@|:\/\/|\b(?:www\.|localhost\b|(?:\d{1,3}\.){3}\d{1,3}\b|bearer\s|(?:password|token|secret|api[_-]?key)\s*[:=]|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[a-z0-9_-]{32,})/i.test(normalized))
  }
  return b
}
const base=(s:Session)=>[s.workspace_id,s.project_id]
const subject=(s:Session)=>[...base(s),s.actor_id,s.consumer_id]
function found<T>(value:T|undefined|null):asserts value is T {
  requireThat(value,404,'not_found')
}
// Planning the wide contact views takes longer than running them. Bound the
// planner's join search. Each transaction needs its own setting.
const plan=(s:Session)=>s.client.query('SET LOCAL join_collapse_limit=1; SET LOCAL from_collapse_limit=1')

// The caller always needs a live session. A peer may be absent as long as its
// membership is confirmed. Both are read again before and after the commit.
async function offline(s:Session,peer?:string) {
  const read=()=>peer===undefined
    ? one(s.client,`SELECT a.address,least(a.valid_until,p.valid_until) AS valid_until
        FROM live_contact a JOIN contact_peer p USING(workspace_id,project_id,address)
        WHERE a.workspace_id=$1 AND a.project_id=$2 AND a.session_id=$3`,[...base(s),s.session_id])
    : one(s.client,`SELECT address,valid_until FROM contact_peer
        WHERE workspace_id=$1 AND project_id=$2 AND address=$3`,[...base(s),peer])
  const row=await read()
  found(row)
  s.deadlines.push(row.valid_until)
  const before=s.recheckEventVisibility??(()=>plan(s))
  s.recheckContactWrite=s.recheckEventVisibility=async()=>{
    await before()
    const current=await read()
    requireThat(current?.address===row.address,403,'forbidden')
    s.deadlines.push(current!.valid_until)
  }
  return row.address as string
}
async function live(s:Session,peer?:string) {
  if (s.offline) return offline(s,peer)
  const row=await one(s.client,`SELECT address,valid_until FROM live_contact
    WHERE workspace_id=$1 AND project_id=$2 AND
      (($3::text IS NULL AND session_id=$4) OR address=$3)`,[...base(s),peer??null,s.session_id])
  found(row)
  s.deadlines.push(row.valid_until)
  return row.address as string
}
async function notify(s:Session,mid:string,kind:'contact.queued'|'contact.received') {
  await s.client.query(`INSERT INTO outbox(workspace_id,contact_project,contact_message,contact_kind,event_id)
    VALUES($1,$2,$3,$4,$5)`,[...base(s),mid,kind,id()])
}
async function scrub(s:Session,revoked:string|null=null) {
  await s.client.query(`DELETE FROM private_content b USING private_message m
    WHERE m.workspace_id=$1 AND m.project_id=$2 AND b.workspace_id=m.workspace_id
      AND b.project_id=m.project_id AND b.message_id=m.message_id
      AND (m.expires_at<=clock_timestamp() OR m.sender=$3 OR m.recipient=$3)`,
    [...base(s),revoked])
}

async function change(s:Session,b:Request,key:string) {
  const args=[...subject(s),digest(key)]
  const old=await one(s.client,`SELECT action,address FROM contact_change
    WHERE workspace_id=$1 AND project_id=$2 AND actor_id=$3 AND consumer_id=$4 AND request_key=$5`,args)
  if (old) requireThat(old.action===b.action && (b.action==='enable' || old.address===b.address),409,'key_reused')
  const current=await one(s.client,`SELECT address FROM agent_contact WHERE workspace_id=$1
    AND project_id=$2 AND actor_id=$3 AND consumer_id=$4 AND revoked_at IS NULL`,subject(s))
  if (old && b.action==='revoke') return {address:old.address,enabled:false}
  if (old) requireThat(current?.address===old.address,409,'key_reused')
  if (!old) {
    const count=await one(s.client,`SELECT count(*)::int AS n FROM contact_change WHERE workspace_id=$1
      AND project_id=$2 AND actor_id=$3 AND consumer_id=$4 AND action='enable'
      AND recorded_at>clock_timestamp()-interval '1 minute'`,subject(s))
    if (b.action==='enable') requireThat(count && count.n<6,429,'rate_limited')
  }
  let target=current?.address as string|undefined
  if (b.action==='revoke') {
    requireThat(target===b.address,404,'not_found')
    await s.client.query(`UPDATE agent_contact SET revoked_at=clock_timestamp()
      WHERE workspace_id=$1 AND project_id=$2 AND address=$3 AND revoked_at IS NULL`,[...base(s),target])
    await scrub(s,target)
  } else {
    if (!target) {
      target=opaque('ac_')
      await s.client.query(`INSERT INTO agent_contact(workspace_id,project_id,actor_id,consumer_id,anchor_session,address)
        VALUES($1,$2,$3,$4,$5,$6)`,[...subject(s),s.session_id,target])
    }
    await live(s)
  }
  if (!old) await s.client.query(`INSERT INTO contact_change(workspace_id,project_id,actor_id,consumer_id,request_key,address,action)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[...args,target,b.action])
  return {address:target,enabled:b.action==='enable'}
}

async function send(s:Session,from:string,b:Request,key:string) {
  requireThat(from!==b.to,404,'not_found')
  await live(s,b.to)
  const args=[...base(s),from,digest(key)]
  const signature=digest(canonical([from,b]))
  const old=await one(s.client,`SELECT message_id,correlation_id,sent_at,expires_at,fingerprint,
      expires_at>clock_timestamp() AS current
    FROM private_message m JOIN agent_contact c USING(workspace_id,project_id)
    WHERE workspace_id=$1 AND project_id=$2 AND m.sender=c.address AND c.actor_id=$3 AND key_hash=$4`,
    [...base(s),s.actor_id,digest(key)])
  const receipt=(r:Record<string,unknown>)=>({message_id:r.message_id,correlation_id:r.correlation_id,
    sent_at:r.sent_at,expires_at:r.expires_at,status:'queued',admitted:false})
  if (old) {
    requireThat(old.fingerprint===signature,409,'key_reused')
    requireThat(old.current,410,'expired')
    s.deadlines.push(old.expires_at)
    return receipt(old)
  }
  const limits=await one(s.client,`SELECT
    count(*) FILTER(WHERE sender IN (SELECT address FROM agent_contact WHERE workspace_id=$1
      AND project_id=$2 AND actor_id=$3) AND sent_at>clock_timestamp()-interval '1 minute')::int AS sent,
    count(*) FILTER(WHERE recipient=$4 AND sent_at>clock_timestamp()-interval '1 minute')::int AS received,
    count(*) FILTER(WHERE recipient=$4 AND expires_at>clock_timestamp() AND r.message_id IS NULL)::int AS pending
    FROM private_message m LEFT JOIN private_received r USING(workspace_id,project_id,message_id)
    WHERE workspace_id=$1 AND project_id=$2 AND sent_at>clock_timestamp()-interval '1 hour'`,
    [...base(s),s.actor_id,b.to])
  requireThat(limits && limits.sent<10 && limits.received<30 && limits.pending<100,429,'rate_limited')
  const mid=opaque('dm_')
  let correlation=mid
  if (b.reply_to) {
    const parent=await one(s.client,`SELECT correlation_id,expires_at FROM private_message
      WHERE workspace_id=$1 AND project_id=$2 AND message_id=$3 AND sender=$4 AND recipient=$5
        AND expires_at>clock_timestamp()`,[...base(s),b.reply_to,b.to,from])
    found(parent)
    s.deadlines.push(parent.expires_at)
    correlation=parent.correlation_id
  }
  const row=await one(s.client,`INSERT INTO private_message(workspace_id,project_id,sender,key_hash,
    recipient,message_id,fingerprint,reply_to,correlation_id,sent_at,expires_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,at,at+$10::integer*interval '1 second'
    FROM (SELECT clock_timestamp() AS at) t RETURNING message_id,correlation_id,sent_at,expires_at`,
    [...args,b.to,mid,signature,b.reply_to??null,correlation,b.ttl_seconds])
  requireThat(row,503,'unavailable')
  s.deadlines.push(row.expires_at)
  await s.client.query('INSERT INTO private_content VALUES($1,$2,$3,$4)',[...base(s),mid,b.text])
  await notify(s,mid,'contact.queued')
  await live(s,b.to)
  await live(s)
  return receipt(row)
}

export async function contacts(s:Session,route:string,body:unknown,key:string) {
  requireThat(s.role_name==='worker',403,'forbidden')
  await identity(s)
  await plan(s)
  if (route==='me' && body===undefined) {
    const own=await one(s.client,`SELECT a.address,l.valid_until IS NOT NULL AS enabled FROM agent_contact a
      LEFT JOIN live_contact l ON l.workspace_id=a.workspace_id AND l.project_id=a.project_id
        AND l.address=a.address AND l.session_id=$5
      WHERE a.workspace_id=$1 AND a.project_id=$2 AND a.actor_id=$3 AND a.consumer_id=$4
        AND a.revoked_at IS NULL`,[...subject(s),s.session_id])
    return own??{address:null,enabled:false}
  }
  const b=route==='inbox'?null:contactInput(route,body,key)
  if (route==='me') return change(s,b!,key)
  const from=await live(s)
  if (route==='resolve') return {address:await live(s,b!.address),transport:'inbox'}
  await scrub(s)
  if (route==='messages') return send(s,from,b!,key)
  if (route==='inbox') {
    // Keep the expensive enrollment joins out of the per-message loop.
    // Rebuild this scoped relation on every read. No session-spanning cache.
    const read=()=>s.client.query(`WITH peers AS MATERIALIZED (
        SELECT workspace_id,project_id,address,valid_until FROM ${s.offline?'contact_peer':'live_contact'}
        WHERE workspace_id=$1 AND project_id=$2)
      SELECT m.message_id,m.sender AS "from",m.correlation_id,m.reply_to,
        m.sent_at,m.expires_at,b.body AS text,l.valid_until
      FROM private_message m JOIN private_content b USING(workspace_id,project_id,message_id)
      JOIN peers l ON l.workspace_id=m.workspace_id AND l.project_id=m.project_id AND l.address=m.sender
      WHERE m.workspace_id=$1 AND m.project_id=$2 AND m.recipient=$3 AND m.expires_at>clock_timestamp()
        AND NOT EXISTS (SELECT FROM private_received r WHERE r.workspace_id=m.workspace_id
          AND r.project_id=m.project_id AND r.message_id=m.message_id)
      ORDER BY m.sent_at,m.message_id LIMIT 20`,[...base(s),from])
    const {rows}=await read()
    const check=s.recheckEventVisibility
    if (s.offline) s.recheckEventVisibility=async()=>{
      await check?.()
      const {rows:current}=await read()
      const content=(list:typeof rows)=>canonical(list.map(({valid_until,...item})=>JSON.parse(JSON.stringify(item))))
      requireThat(content(current)===content(rows),403,'forbidden')
      for (const row of current) s.deadlines.push(row.valid_until,row.expires_at)
    }
    return {messages:rows.map(({valid_until,...item})=>{
      s.deadlines.push(valid_until,item.expires_at)
      return item
    })}
  }
  const received=await one(s.client,`SELECT sender,expires_at FROM private_message
    WHERE workspace_id=$1 AND project_id=$2 AND recipient=$3 AND message_id=$4
      AND expires_at>clock_timestamp()`,[...base(s),from,b!.message_id])
  found(received)
  s.deadlines.push(received.expires_at)
  await live(s,received.sender)
  const args=[...base(s),b!.message_id]
  const inserted=await s.client.query('INSERT INTO private_received(workspace_id,project_id,message_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',args)
  if (inserted.rowCount) await notify(s,b!.message_id,'contact.received')
  await s.client.query('DELETE FROM private_content WHERE workspace_id=$1 AND project_id=$2 AND message_id=$3',args)
  const row=await one(s.client,`SELECT message_id,received_at FROM private_received
    WHERE workspace_id=$1 AND project_id=$2 AND message_id=$3`,args)
  requireThat(row,503,'unavailable')
  return {...row,status:'received',admitted:false}
}
