import { identifier, isTimestamp } from './operations.ts'

type Test = (value:any) => boolean
const id:Test = v => typeof v === 'string' && identifier.test(v)
const text:Test = v => typeof v === 'string' && v !== ''
const bool:Test = v => typeof v === 'boolean'
const count:Test = v => Number.isSafeInteger(v) && v >= 1
const cursor:Test = v => text(v) && v.length <= 2048
const oneOf = (...values:string[]):Test => v => values.includes(v)
const nullable = (test:Test):Test => v => v === null || test(v)
const list = (test:Test):Test => v => Array.isArray(v) && v.every(test)
const shape = (fields:Record<string,Test>):Test => v =>
  v !== null && typeof v === 'object' && Object.entries(fields).every(([name, test]) => test(v[name]))

const state = oneOf('proposed', 'ready', 'active', 'blocked', 'in_review', 'awaiting_verification', 'verified', 'cancelled', 'superseded')

export interface Task {
  task_id:string; project_id:string; version:number; title:string; state:string; next_actor_id:string|null; next_action:string
  next_check_at:string|null; missing:string[]; active_fence:number|null; lease_expires_at:string|null; updated_at:string
}
export interface Notice { notice_id:string; kind:string; summary:string; reference_id:string; at:string }
export interface Brief {
  actor_id:string; as_of:string; cursor:string; primary:Task|null; notices:Notice[]; must_fetch:string[]
  coverage:string; can_execute:boolean
}
export interface Event { event_id:string; kind:string; recorded_at:string; actor_id:string; entity_id:string; entity_version:number }
export interface Page { events:Event[]; cursor:string; has_more:boolean }
export interface Receipt {
  event_id:string; task_id:string; version:number; state:string; recorded_at:string; reference_id:string|null; missing:string[]
}
export interface Checkpoint {
  task_id:string; version:number; checkpoint_id:string; progress:string|null; artifact_id:string|null; next_action:string
}
export interface Health { status:string; version:string }
export interface Problem { code:string; message:string; trace_id:string; current_version?:number; missing?:string[] }

export const isHealth = shape({ status:oneOf('ok', 'ready'), version:text })
export const isTask = shape({ task_id:id, project_id:id, version:count, title:text, state, next_actor_id:nullable(id),
  next_action:text, next_check_at:nullable(isTimestamp), subject_id:nullable(id), policy_revision:nullable(id), missing:list(id),
  active_fence:nullable(count), lease_expires_at:nullable(isTimestamp), updated_at:isTimestamp })
// next() rechecks readiness and view() exposes a lease only for active work.
const readyCandidate:Test = task => isTask(task) && task.state === 'ready' &&
  task.active_fence === null && task.lease_expires_at === null
export const isReadyTask = shape({ task:nullable(readyCandidate) })
export const isCheckpoint = shape({ task_id:id, version:count, checkpoint_id:id, progress:nullable(text),
  artifact_id:nullable(id), next_action:text })
const isNotice = shape({ notice_id:id, summary:text, reference_id:id, at:isTimestamp,
  kind:oneOf('stop', 'decision', 'conflict', 'claim', 'offer', 'review', 'evidence', 'question', 'deadline', 'update') })
export const isBrief = shape({ actor_id:id, as_of:isTimestamp, cursor, primary:nullable(isTask), notices:list(isNotice),
  must_fetch:list(id), coverage:oneOf('current', 'partial', 'stale'), can_execute:bool })
const isEvent = shape({ event_id:id, kind:text, recorded_at:isTimestamp, actor_id:id, entity_id:id, entity_version:count })
export const isPage = shape({ events:list(isEvent), cursor, has_more:bool })
export const isReceipt = shape({ event_id:id, task_id:id, version:count, state, recorded_at:isTimestamp,
  reference_id:nullable(id), missing:list(id) })
export const isProblem = shape({ code:v => typeof v === 'string' && /^[a-z_]{1,64}$/.test(v), message:text, trace_id:id,
  current_version:v => v === undefined || count(v), missing:v => v === undefined || list(id)(v) })
