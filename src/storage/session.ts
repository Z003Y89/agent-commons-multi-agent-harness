import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { digest, requireThat } from '../core/contract.ts'

export interface Session {
  client: PoolClient
  pool?:Pool
  workspace_id:string
  session_id:string
  actor_id:string
  project_id:string
  role_name:string
  consumer_id:string
  grant_revision:string
  paused:boolean
  policy_revision:string
  criteria:string[]
  last_seq:string
  deadlines:Date[]
  confirmObservation?:(at:Date)=>boolean
  offline?:boolean
  recheckContactWrite?:()=>Promise<void>
  recheckEventVisibility?:()=>Promise<void>
}
export async function one<T extends QueryResultRow = QueryResultRow>(client:PoolClient,sql:string,params:unknown[]) {
  return (await client.query<T>(sql,params)).rows[0] as T|undefined
}
// All stages wait without holding a client. Only the database row lock
// serializes writes across API processes.
type Gate={active:number; waiting:Array<()=>void>}
const gate=():Gate=>({active:0,waiting:[]})
const probeLimit=2
const screeningLimit=512
const sharedLookupLimit=320
const writerLimit=1024
const workspaceLimit=258
const waitMs=6000
type Probe={done:Promise<void>;callers:number}
async function acquire(group:Gate,activeLimit:number,limit:number,deadline:number) {
  const remaining=deadline-performance.now()
  if (remaining<=0) throw new Error('queue timeout')
  if (group.active<activeLimit) group.active++
  else {
    requireThat(group.waiting.length<limit,503,'unavailable')
    await new Promise<void>((resolve,reject)=>{
      const resume=()=>{clearTimeout(timer);resolve()}
      const timer=setTimeout(()=>{
        const index=group.waiting.indexOf(resume)
        if (index!==-1) group.waiting.splice(index,1)
        reject(new Error('queue timeout'))
      },Math.ceil(remaining))
      group.waiting.push(resume)
    })
  }
  return ()=>{
    const resume=group.waiting.shift()
    if (resume) resume()
    else group.active--
  }
}

// On the six-client service, allow four simultaneous writer checkouts.
// The fifth place may serve a probe, the sixth remains available to
// ordinary reads and readiness. Neither gate creates a new connection.
function makeCapacity(pool:Pool) {
  const size=pool.options?.max??6
  return {writers:gate(),combined:gate(),groups:new Map<string,Gate>(),pending:0,
    screening:{gate:gate(),pending:0,checks:new Map<string,Probe>()},
    writerSlots:Math.max(1,size-2),combinedSlots:Math.max(1,size-1)}
}
type Capacity=ReturnType<typeof makeCapacity>
const capacities=new WeakMap<Pool,Capacity>()

async function withCheckout<T>(capacity:Capacity,deadline:number,run:()=>Promise<T>) {
  const release=await acquire(capacity.combined,capacity.combinedSlots,probeLimit+1,deadline)
  try {
    if (performance.now()>=deadline) throw new Error('queue timeout')
    return await run()
  } finally {release()}
}

// Only concurrent lookups for the exact same pool, workspace and token
// digest share work. No authorization result survives the lookup. Bound
// followers too, so one lookup cannot take every pending place.
async function screen(pool:Pool,workspace:string,hash:string,capacity:Capacity) {
  const state=capacity.screening
  const key=workspace+':'+hash
  let probe=state.checks.get(key)
  requireThat(state.pending<screeningLimit && (!probe || probe.callers<sharedLookupLimit),503,'unavailable')
  if (!probe) {
    const {gate,checks}=state
    const deadline=performance.now()+waitMs
    const done=acquire(gate,probeLimit,screeningLimit-probeLimit,deadline).then(async release=>{
      try {
        await withCheckout(capacity,deadline,()=>runTransaction(pool,workspace,hash,'screen',async()=>undefined))
      } finally {release()}
    }).finally(()=>{checks.delete(key)})
    probe={done,callers:0}
    checks.set(key,probe)
  }
  state.pending++
  probe.callers++
  try { await probe.done }
  finally { state.pending-- }
}

export async function transact<T>(pool:Pool,workspace:string,bearer:string,write:boolean,
  action:(s:Session)=>Promise<T>) {
  const hash=digest(bearer)
  if (!write) return runTransaction(pool,workspace,hash,'read',action)
  const capacity=capacities.get(pool)??makeCapacity(pool)
  capacities.set(pool,capacity)
  await screen(pool,workspace,hash,capacity)
  requireThat(capacity.pending<writerLimit,503,'unavailable')
  const {groups}=capacity
  const group=groups.get(workspace)??gate()
  groups.set(workspace,group)
  capacity.pending++
  // Only the head of each workspace FIFO competes for the pool. Rejoin
  // at the tail behind other waiting workspaces after every transaction.
  const deadline=performance.now()+waitMs
  let leave:(()=>void)|undefined
  try {
    leave=await acquire(group,1,workspaceLimit-1,deadline)
    const release=await acquire(capacity.writers,capacity.writerSlots,writerLimit,deadline)
    try {
      return await withCheckout(capacity,deadline,()=>runTransaction(pool,workspace,hash,'write',action))
    } finally {release()}
  } finally {
    capacity.pending--
    leave?.()
    if (!group.active && groups.get(workspace)===group) groups.delete(workspace)
  }
}

async function runTransaction<T>(pool:Pool,workspace:string,tokenHash:string,mode:'read'|'write'|'screen',
  action:(s:Session)=>Promise<T>) {
  const write=mode==='write'
  const client = await pool.connect()
  let broken = false
  // pg-pool removes its idle error listener while this client is checked out.
  // Never throw from the event handler or return a failed client to the pool.
  const lost=()=>{ broken=true }
  client.on('error',lost)
  try {
    await client.query(write?'BEGIN':mode==='screen'?'BEGIN READ ONLY':'BEGIN ISOLATION LEVEL REPEATABLE READ')
    await client.query("SET LOCAL search_path=commons,pg_catalog; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'")
    await client.query("SELECT set_config('app.workspace_id',$1,true)",[workspace])
    const auth = async () => (await client.query<Session & {checked_at:Date}>({
      name:'commons-session-v1',values:[workspace,tokenHash],text:`
      SELECT s.workspace_id,s.project_id,s.actor_id,s.session_id,s.role_name,s.consumer_id,
             p.grant_revision,p.paused,p.policy_revision,p.criteria,w.last_seq,clock_timestamp() AS checked_at
      FROM session_grant s JOIN project p USING(workspace_id,project_id)
      JOIN workspace_clock w USING(workspace_id)
      WHERE s.workspace_id=$1 AND s.token_hash=$2 AND NOT s.revoked AND s.expires_at>clock_timestamp()`
    })).rows[0]
    let session = await auth()
    requireThat(session,401,'unauthenticated')
    if (write) {
      await client.query('SELECT last_seq FROM workspace_clock WHERE workspace_id=$1 FOR UPDATE',[workspace])
      session = await auth()
      requireThat(session,401,'unauthenticated')
    }
    const authorized=session
    const context:Session={...authorized,client,pool,deadlines:[]}
    const result = await action(context)
    if (broken) throw new Error('connection unavailable')
    const confirm=async()=>{
      const current = await auth()
      requireThat(current && current.workspace_id===authorized.workspace_id &&
        current.session_id===authorized.session_id && current.actor_id===authorized.actor_id &&
        current.project_id===authorized.project_id && current.grant_revision===authorized.grant_revision &&
        current.role_name===authorized.role_name && current.paused===authorized.paused &&
        current.policy_revision===authorized.policy_revision && current.consumer_id===authorized.consumer_id,403,'forbidden')
      // All authority used by this attempt must survive to the final DB check.
      requireThat(context.deadlines.every(limit=>limit>current.checked_at),409,'fence_expired')
      if (context.confirmObservation) requireThat(context.confirmObservation(current.checked_at),403,'forbidden')
    }
    if (write) {
      await context.recheckContactWrite?.()
      await confirm()
    }
    if (broken) throw new Error('connection unavailable')
    await client.query(mode==='screen'?'ROLLBACK':'COMMIT')
    if (write && context.recheckEventVisibility) {
      // Event projections and offline contact routes use this second,
      // read-only snapshot. A
      // withheld cursor may already exist, but is not a consumer ACK.
      if (broken) throw new Error('connection unavailable')
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL search_path=commons,pg_catalog; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'")
      await client.query("SELECT set_config('app.workspace_id',$1,true)",[workspace])
      await context.recheckEventVisibility()
      await confirm()
      await client.query('ROLLBACK')
      if (broken) throw new Error('connection unavailable')
    }
    return result
  } catch (error) {
    if (!broken) {
      try { await client.query('ROLLBACK') } catch { broken = true }
    }
    throw error
  } finally {
    client.off('error',lost)
    client.release(broken)
  }
}
