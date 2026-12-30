import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { parse } from 'yaml'

export class Problem extends Error {
  status: number
  current_version?: number
  constructor(status:number, code:string, version?:number) {
    super(code)
    this.status = status
    this.current_version = version
  }
}
export function requireThat(ok:unknown, status=422, code='precondition_failed'): asserts ok {
  if (!ok) throw new Problem(status,code)
}
export function valid(ok:unknown): asserts ok { requireThat(ok,400,'invalid_request') }
export const id = () => 'id_' + randomUUID()
export const digest = (value:string) => createHash('sha256').update(value).digest('hex')
export const identifier = /^[a-z][a-z0-9_-]{1,95}$/

const {components} = parse(readFileSync(new URL('../../contracts/openapi.yaml',import.meta.url),'utf8'))
const {schemas} = components
const ajv = new Ajv2020({strict:false,ownProperties:true})
formats.default(ajv)
const supported = [
  'CreateTask','AcceptProposal','Assign','Claim','Checkpoint','Renew','Release',
  'Block','OfferHandoff','AcceptHandoff','DeclineHandoff'
]
for (const [name,operation,keys] of [
  ['ReserveNext','reserve_next',[]], ['AckOffer','ack_offer',['invitation_id']],
  ['Retire','retire_invitation',['invitation_id','evidence_id']],
  ['Admit','admit',['invitation_id','evidence_id']],
  ['SettleExpired','settle_expired',['attempt_id','evidence_id']]
] as [string,string,string[]][]) {
  const schema = structuredClone(operation==='settle_expired'?schemas.Release:schemas.Assign)
  schema.properties.operation.const = operation
  if (keys.length) schema.properties.input = {
    type:'object',additionalProperties:false,required:keys,
    properties:Object.fromEntries(keys.map(k => [k,schemas.Identifier]))
  }
  schemas[name] = schema
  supported.push(name)
}
const compile = (name:string) => ajv.compile({components,$ref:'#/components/schemas/'+name})
const commands = new Map<string,ReturnType<typeof compile>>(supported.map(name =>
  [schemas[name].properties.operation.const,compile(name)]))
export const ack = compile('Ack')
export const response = Object.fromEntries(['Brief','Receipt','Page','Task','Problem'].map(k=>[k,compile(k)]))

export interface Command {
  operation:string
  task_id:string
  expected_version:number
  fence?:number
  input: {
    project_id:string; source_id:string; request_key:string; title:string; next_action:string; attempt_id:string
    criteria:string[]; policy_revision:string; invitation_id:string; evidence_id:string
    recipient_id:string; expires_at:string; reason:string; lease_seconds?:number; next_check_at:string
    progress:string; eta_at?:string; artifact_id?:string; checkpoint_id:string; bundle_id:string
    offer_id:string; access_receipt_id:string; unblocker_id:string; wait_for?:string
  }
}
export function command(body:unknown):Command {
  const c = body as Command
  valid(commands.get(c?.operation)?.(body) && !c.input.wait_for)
  return c
}

// JSON.parse validates syntax. Scan complete string tokens to reject repeated
// decoded property names (including escaped equivalents) before using any value.
export function decode(buffer:Buffer) {
  try {
    const raw = new TextDecoder('utf-8',{fatal:true}).decode(buffer)
    const result = JSON.parse(raw)
    const stack:Set<string>[] = []
    for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      if (token==='{' || token==='[') stack.push(new Set())
      else if (token==='}' || token===']') stack.pop()
      else if (token.endsWith(':')) {
        const name = JSON.parse(token.slice(0,-1))
        const names = stack.at(-1)!
        valid(!names.has(name))
        names.add(name)
      } else if (token[0]!=='"') valid(/^-?\d+$/.test(token) && Number.isSafeInteger(Number(token)))
      valid(stack.length <= 16)
    }
    valid(!raw.includes('\\u0000'))
    return result
  } catch { throw new Problem(400,'invalid_request') }
}
export function canonical(value:unknown):string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    const record = value as Record<string,unknown>
    return '{'+Object.keys(record).sort().map(k=>JSON.stringify(k)+':'+canonical(record[k])).join(',')+'}'
  }
  return JSON.stringify(value)
}
