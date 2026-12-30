import { check } from './failure.ts'

export const identifier = /^[a-z][a-z0-9_-]{1,95}$/
export const idempotencyKey = /^[A-Za-z0-9_-]{16,128}$/
const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/

export function isTimestamp(value:unknown) {
  if (typeof value !== 'string' || !instant.test(value)) return false
  const date = new Date(value)
  // Date rolls impossible days over instead of rejecting them.
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
}

export interface Operation { task:boolean; fence:boolean; input:Record<string,string> }
const spec = (input:Record<string,string>, fence = false, task = true):Operation => ({ task, fence, input })
const assignment = spec({ recipient_id:'identifier', expires_at:'timestamp', reason:'text:500' })
const evidence = spec({ invitation_id:'identifier', evidence_id:'identifier' })

/** Operations served by core-mvp-1. A trailing question mark marks an optional field. */
export const operations:Record<string,Operation> = {
  create_task:spec({ project_id:'identifier', source_id:'identifier', request_key:'identifier', title:'text:180',
    next_action:'text:500' }, false, false),
  accept_proposal:spec({ policy_revision:'identifier', criteria:'identifiers:32' }),
  assign:assignment,
  reserve_next:assignment,
  ack_offer:spec({ invitation_id:'identifier' }),
  admit:evidence,
  retire_invitation:evidence,
  claim:spec({ next_check_at:'timestamp', eta_at:'timestamp?', invitation_id:'identifier?', lease_seconds:'integer:60-7200?' }),
  renew:spec({ lease_seconds:'integer:60-7200' }, true),
  checkpoint:spec({ progress:'text:1200', next_action:'text:500', next_check_at:'timestamp', eta_at:'timestamp?',
    artifact_id:'identifier?' }, true),
  offer_handoff:spec({ recipient_id:'identifier', bundle_id:'identifier', checkpoint_id:'identifier', expires_at:'timestamp' }, true),
  accept_handoff:spec({ offer_id:'identifier', access_receipt_id:'identifier', next_check_at:'timestamp' }),
  decline_handoff:spec({ offer_id:'identifier', reason:'text:500' }),
  release:spec({ checkpoint_id:'identifier', reason:'text:500' }, true),
  block:spec({ reason:'text:500', unblocker_id:'identifier', next_check_at:'timestamp' }, true)
}

function matches(kind:string, value:unknown):boolean {
  const [name, limit] = kind.replace('?', '').split(':')
  if (name === 'identifier') return typeof value === 'string' && identifier.test(value)
  if (name === 'timestamp') return isTimestamp(value)
  if (name === 'text') return typeof value === 'string' && value !== '' && [...value].length <= Number(limit) && !value.includes('\0')
  if (name === 'identifiers') return Array.isArray(value) && value.length > 0 && value.length <= Number(limit) &&
    value.every(item => matches('identifier', item))
  const [low, high] = limit.split('-').map(Number)
  return Number.isSafeInteger(value) && value as number >= low && value as number <= high
}

/** Parse an object, refusing repeated names which JSON.parse would silently merge. */
export function parseInput(text:string):Record<string,unknown> {
  let value:unknown
  try { value = JSON.parse(text) } catch { check(false, 'Command input must be valid JSON') }
  check(value && typeof value === 'object' && !Array.isArray(value), 'Command input must be a JSON object')
  const scopes:Set<string>[] = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') scopes.push(new Set())
    else if (token === '}' || token === ']') scopes.pop()
    else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1))
      check(!scopes.at(-1)!.has(name), 'Command input repeats a field name')
      scopes.at(-1)!.add(name)
    }
  }
  return value as Record<string,unknown>
}

/** Convert repeated --set name=value options using the declared field types. */
export function parseFields(operation:Operation, pairs:string[]) {
  const input:Record<string,unknown> = {}
  for (const pair of pairs) {
    const split = pair.indexOf('=')
    const name = pair.slice(0, split)
    check(split > 0 && Object.hasOwn(operation.input, name), '--set needs name=value with one of: ' + Object.keys(operation.input).join(', '))
    check(!Object.hasOwn(input, name), '--set repeats ' + name)
    const raw = pair.slice(split + 1), kind = operation.input[name]
    input[name] = kind.startsWith('integer') && /^\d+$/.test(raw) ? Number(raw)
      : kind.startsWith('identifiers') ? raw.split(',') : raw
  }
  return input
}

export function buildCommand(name:string, target:{ task?:string; version?:number; fence?:number }, input:Record<string,unknown>) {
  const operation = operations[name]
  for (const field of Object.keys(input)) {
    check(Object.hasOwn(operation.input, field), `${name} input accepts only: ` + Object.keys(operation.input).join(', '))
  }
  const ordered:Record<string,unknown> = {}
  // One field order gives equal requests equal bytes, however they were entered.
  for (const [field, kind] of Object.entries(operation.input)) {
    if (!Object.hasOwn(input, field)) check(kind.endsWith('?'), `${name} requires ${field}`)
    else {
      check(matches(kind, input[field]), `${field} must be ${kind.replace('?', '')}`)
      ordered[field] = input[field]
    }
  }
  if (operation.task) check(target.task && target.version, `${name} requires --task and --expected-version`)
  else check(!target.task && !target.version, `${name} does not take --task or --expected-version`)
  check(operation.fence === (target.fence !== undefined), `${name} ${operation.fence ? 'requires' : 'does not take'} --fence`)
  const body = JSON.stringify({ operation:name, task_id:target.task, expected_version:target.version, fence:target.fence, input:ordered })
  check(Buffer.byteLength(body) <= 65536, 'Command exceeds 64 KiB')
  return body
}
