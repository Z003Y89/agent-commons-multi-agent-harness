// Private parent/child bridge. No listener or authority supplied by worker commands.
// Only the independently authorized parent owns the selected Codex app-server channel.
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { identifier } from '../src/cli/operations.ts'
import { isReceipt } from '../src/cli/responses.ts'

const kind = 'commons.wake.v1'
const unknown = Object.freeze({status:'unknown'})
const id = value => typeof value === 'string' && identifier.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0
const exact = (value, fields) => !!value && same(Object.keys(value).sort(), fields.split(' ').sort())
const name = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)
const opaque = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

// Compare the protected identity to the last worker-scoped /identity observation.
// The fingerprint is a consistency check only, never a bearer or grant.
export function enrollmentKey(i) {
  const decimal = value => typeof value === 'string' && /^[1-9][0-9]{0,255}$/.test(value)
  if (![i.tenant_id,i.binding_id,i.policy_revision].every(id) ||
      ![i.repository_id,i.authority_epoch,i.grant_revision].every(decimal) ||
      typeof i.provider_instance_id !== 'string' || !/^[a-zA-Z0-9._-]{1,256}$/.test(i.provider_instance_id) ||
      typeof i.expires_at !== 'string' || !Number.isFinite(Date.parse(i.expires_at))) return null
  return createHash('sha256').update(JSON.stringify([i.tenant_id,i.provider_instance_id,i.repository_id,
    i.binding_id,i.authority_epoch,i.policy_revision,i.grant_revision,i.expires_at])).digest('hex')
}

function validScope(s) {
  return exact(s, 'run_id worker provider workspace_id project_id consumer_id actor_id session_id task_id invitation_id origin at enrollment') &&
    typeof s.enrollment === 'string' && /^[a-f0-9]{64}$/.test(s.enrollment) &&
    typeof s.run_id === 'string' && /^[0-9a-f]{32}$/.test(s.run_id) && name(s.worker) && name(s.provider) &&
    [s.workspace_id,s.project_id,s.consumer_id,s.actor_id,s.session_id,s.task_id,s.invitation_id].every(id) &&
    positive(s.at) && typeof s.origin === 'string' && s.origin.length > 0
}
export function validDispatch(d) {
  return validScope(d?.scope) && Number.isSafeInteger(d.reads) && d.reads >= 0 &&
    (['intent','turn-observed'].includes(d.stage) && exact(d,'scope reads stage') ||
      d.stage === 'confirmed' && exact(d,'scope reads stage first_work_at confirmation_event_id') &&
      id(d.confirmation_event_id) && positive(d.first_work_at) && d.first_work_at >= d.scope.at && d.first_work_at <= 8640000000000000)
}
export function verifiedWork(r,s) {
  return exact(r,'status admission ownership provider first_work_at confirmation_event_id') &&
    r.status === 'confirmed' && r.admission === 'committed' && r.ownership === 'current' && r.provider === 'unknown' &&
    id(r.confirmation_event_id) && positive(r.first_work_at) && r.first_work_at >= s.at && r.first_work_at <= Date.now()
}

// Only request metadata crosses this channel. Retry projection reads, never issue.
// No process message listener persists after the last outstanding operation.
const pending = new Map()
function answer(m) {
  if (m?.kind === kind) pending.get(m.id)?.(m)
}
export function hostRequest(action, scope) {
  if (!process.connected || !validScope(scope)) return Promise.resolve(unknown)
  const request = {kind, id:randomUUID(), action, scope}
  return new Promise(resolve => {
    const timer = setTimeout(finish, 5000)
    function finish(m) {
      if (!pending.delete(request.id)) return
      clearTimeout(timer)
      if (!pending.size) process.off('message',answer)
      resolve(m?.action === action && same(m.scope,scope) ? m.result : unknown)
    }
    if (!pending.size) process.on('message',answer)
    pending.set(request.id,finish)
    try { process.send(request, err => { if (err) finish() }) } catch { finish() }
  })
}

function matches(ticket,s) {
  const {pin:p,identity:i} = ticket.association.binding
  const {ack,after,ack_committed_at} = ticket
  const now = Date.now()
  return same(ticket.scope,s) && p.kind === 'task.reserve_next' && p.task_id === s.task_id &&
    [p.event_id,p.assignment_id,p.policy_revision,p.decision_id,p.coordinator_session_id].every(id) &&
    new Set([p.event_id,p.assignment_id,ack?.event_id]).size === 3 &&
    typeof p.grant_revision === 'string' && /^[1-9][0-9]{0,18}$/.test(p.grant_revision) &&
    p.event_id === p.reservation_event_id && p.trigger_task_id === s.task_id && p.trigger_version === p.version &&
    positive(p.version) && p.invitation_id === s.invitation_id && i.provider === 'codex-app-server' &&
    [p,i].every(v => v.workspace_id === s.workspace_id && v.project_id === s.project_id &&
      v.worker_session_id === s.session_id && v.worker_consumer_id === s.consumer_id && v.recipient_id === s.actor_id) &&
    enrollmentKey(i) === s.enrollment && p.grant_revision === i.grant_revision && p.policy_revision === i.policy_revision && i.role === 'worker' &&
    opaque(i.thread_id) && opaque(i.channel_id) && ticket.channel.id === i.channel_id &&
    id(ticket.association.intent_id) && positive(ticket.request_id) && opaque(after) &&
    exact(ack,'event_id task_id version reference_id recorded_at state missing') &&
    isReceipt(ack) && ack.missing.length <= 100 && Array.from(ack.missing).every(id) &&
    new Date(ack.recorded_at).toISOString() === ack.recorded_at &&
    ack.task_id === s.task_id && ack.version === p.version+2 &&
    ack.reference_id === s.invitation_id && ack.state === 'ready' &&
    Date.parse(p.recorded_at) <= Date.parse(ack.recorded_at) && Date.parse(ack.recorded_at) <= ack_committed_at &&
    positive(ack_committed_at) && ack_committed_at <= now && s.at <= now && now < s.at+5000 &&
    positive(p.expires_at) && positive(ticket.authority_until) && now < p.expires_at &&
    now < Date.parse(i.expires_at) && now < ticket.authority_until
}

// The parent supplies an initialized, exclusive channel. No session creation,
// automatic approval, steering, thread lookup, prompt from the brief or RPC retry.
function issue(ticket,s) {
  if (!matches(ticket,s)) return unknown
  const {association,channel,request_id,after,text} = ticket
  const {thread_id,channel_id} = association.binding.identity
  const original = structuredClone({ack:ticket.ack,ack_committed_at:ticket.ack_committed_at,after})
  const pinned = structuredClone(association)
  // Compare to an independent read of the original committed receipt and
  // ordered link. A current invitation or a similar ACK is insufficient.
  const current = () => matches(ticket,s) && same(ticket.association,pinned) &&
    ticket.channel === channel && ticket.request_id === request_id && ticket.text === text &&
    same(original,{ack:ticket.ack,ack_committed_at:ticket.ack_committed_at,after:ticket.after}) &&
    same(original,ticket.readAck())
  if (typeof text !== 'string' || !text.trim() || text.length > 16384 ||
      createHash('sha256').update(text).digest('hex') !== association.command_digest) return unknown
  const frame = JSON.stringify({id:request_id,method:'turn/start',params:{
    threadId:thread_id,input:[{type:'text',text}]
  }}) + '\n'
  const requested_at = Date.now()
  const request = {request_id,thread_id,channel_id,after,requested_at,
    intent_id:association.intent_id,command_digest:association.command_digest}
  const turn = v => opaque(v?.id) && v.status === 'inProgress' && Array.isArray(v.items)
  return new Promise(resolve => {
    let result, event, done = false, writing = false
    const timer = setTimeout(stop, 4500)
    function finish(value) {
      if (done) return
      done = true
      clearTimeout(timer)
      channel.off('message',receive)
      channel.off('close',stop)
      channel.off('error',stop)
      resolve(value)
    }
    function stop() { finish(unknown) }
    function receive(m) {
      try {
        if (done || !writing || !m || 'error' in m || m.method && m.id !== undefined) return stop()
        if (m.method === 'turn/started') {
          if (event || m.params?.threadId !== thread_id || !turn(m.params?.turn)) return stop()
          event = structuredClone(m)
        } else if (m.id === request_id) {
          if (result || !turn(m.result?.turn)) return stop()
          result = structuredClone(m)
        } else if (m.method === 'turn/completed' || m.method === 'error' ||
          m.method === 'thread/status/changed' && m.params?.status?.activeFlags?.length) return stop()
        if (!event || !result) return
        if (result.result.turn.id !== event.params.turn.id || !current()) return stop()
        const record = {request:{id:request_id,method:'turn/start',threadId:thread_id},
          requested_at, observed_at:Date.now(), response:result, notification:event}
        if (ticket.recordStart(record) !== true) return stop()
        finish({status:'turn-observed'})
      } catch { stop() }
    }
    try {
      channel.on('message',receive)
      channel.once('close',stop)
      channel.once('error',stop)
      // No await between the protected one-shot issue decision and the write.
      if (done || !current() || ticket.beforeIssue(Object.freeze(request)) !== true || done || !current()) return stop()
      writing = true
      channel.stdin.write(frame, err => { if (err) stop() })
    } catch { stop() }
  })
}

// Attach to a supervisor child the host itself spawned with an IPC descriptor.
// withLease resolves the registered selection, consumes its durable single-use
// authorization and runs the callback synchronously under its withdrawal lock.
// The parent must independently authorize the scope, including on every read.
export function attachWakeHost(child, host) {
  const issued = new Set()
  const projecting = new Set()
  async function handle(message) {
    if (!exact(message,'kind id action scope') || message.kind !== kind || !opaque(message.id) ||
        !validScope(message.scope) || !['issue','project'].includes(message.action)) return
    const {scope,action} = message
    Object.freeze(scope)
    let result = unknown
    try {
      if (action === 'issue') {
        const key = JSON.stringify([scope.workspace_id,scope.project_id,scope.invitation_id])
        if (!issued.has(key) && issued.size < 64) {
          issued.add(key)
          let operation, open = true
          try {
            host.withLease(scope, ticket => {
              if (!open || !child.connected) return
              open = false
              operation = issue(ticket,scope)
            })
          } finally { open = false }
          if (operation) result = await operation
        }
      } else if (!projecting.has(scope.run_id) && projecting.size < 64) {
        projecting.add(scope.run_id)
        try {
          const port = host.lookup(scope)
          if (same(port?.scope,scope) && id(port.serviceId) && port.pool) {
            // Snapshot the targets, not the mutable directory entry. A restart
            // or withdrawal can retire the mapping while the projector awaits CORE.
            const {pool,serviceId} = port
            const value = await port.project(pool,serviceId,scope.run_id)
            if (verifiedWork(value,scope) && child.connected) {
              const retained = structuredClone(value)
              const current = host.lookup(scope)
              if (current?.pool === pool && current.serviceId === serviceId &&
                  same(current.scope,scope) && verifiedWork(retained,scope)) result = retained
            }
          }
        } finally { projecting.delete(scope.run_id) }
      }
    } catch { /* No private errors or provider output sent to the worker. */ }
    if (child.connected) {
      try { child.send({...message,result}, () => {}) } catch {}
    }
  }
  child.on('message',handle)
  child.once('exit', () => child.off('message', handle))
}
