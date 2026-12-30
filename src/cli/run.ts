import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { parseArgs } from 'node:util'
import metadata from '../../package.json' with { type:'json' }
import { apiUrl, bearer, checkRuntime, scoped, type Env } from './config.ts'
import { check, exits, Failure, type Outcome } from './failure.ts'
import { call, stopIntercepting, type Connection, type Request } from './http.ts'
import { buildCommand, idempotencyKey, identifier, operations, parseFields, parseInput } from './operations.ts'
import { human, json } from './render.ts'
import { summarizeActivity } from './activity.ts'
import { isBrief, isCheckpoint, isHealth, isPage, isReadyTask, isReceipt, isTask, type Event, type Page, type Task } from './responses.ts'

const help = `Agent Commons client

Usage: node src/cli/main.ts <command> [options]

Reads
  status                         Service liveness and readiness. Sends no credentials.
  ready                          Readiness only. Sends no credentials.
  brief                          Current brief for this session and consumer.
  task <task_id>                 One task.
  checkpoint <task_id>           Latest checkpoint of a task.
  next-ready                     Next ready task for a worker. Claims nothing.
  changes --after CURSOR         Events after a cursor. Acknowledges nothing.
  activity --after CURSOR        Counts of observed events by actor. Not a liveness report.
      [--limit 1-200] [--pages 1-20]  (both commands)

Writes, only when requested
  ack --cursor CURSOR            Advance this consumer's read position.
  command <operation> --key KEY  Send one command.
      [--task ID --expected-version N] [--fence N]
      [--set name=value ... | --input FILE | --input -]
      [--replay]                 Declare that an earlier send has an unknown outcome.

Other
  new-key                        Print a fresh idempotency key.
  --help, --version

Options for every request
  --json                         One JSON object on standard output.
  --timeout-ms 100-60000         Limit for each attempt. Default 10000.
  --retries 0-5                  Extra attempts after transient failures. Default 2.

Operations
  ${Object.keys(operations).slice(0, 8).join(', ')},
  ${Object.keys(operations).slice(8).join(', ')}

Environment
  AC_API_URL       Default http://127.0.0.1:8080. Other hosts require https.
  AC_WORKSPACE_ID  Workspace for every scoped request.
  AC_CONSUMER_ID   Consumer for brief, changes and ack.
  AC_TOKEN_FILE    Absolute path of a private file (mode 0600) holding the bearer.
  AC_TOKEN         Bearer value. Set exactly one of the two.

Exit codes
  0 success               4 conflict or failed precondition
  1 protocol or internal  5 retryable failure
  2 invalid input         6 expired cursor
  3 denied or not found   7 write outcome unknown, replay it unchanged with --replay
`

const common = ['json', 'timeout-ms', 'retries']
const commands:Record<string,{ options:string[]; argument?:string }> = {
  status:{ options:common }, ready:{ options:common }, brief:{ options:common }, 'next-ready':{ options:common },
  task:{ options:common, argument:'task_id' }, checkpoint:{ options:common, argument:'task_id' },
  changes:{ options:[...common, 'after', 'limit', 'pages'] }, activity:{ options:[...common, 'after', 'limit', 'pages'] },
  ack:{ options:[...common, 'cursor'] },
  command:{ options:[...common, 'key', 'replay', 'task', 'expected-version', 'fence', 'set', 'input'], argument:'operation' },
  'new-key':{ options:['json'] }
}
const text = { type:'string' } as const
const options = {
  help:{ type:'boolean', short:'h' }, version:{ type:'boolean' }, json:{ type:'boolean' }, 'timeout-ms':text, retries:text,
  after:text, limit:text, pages:text, cursor:text, key:text, task:text, 'expected-version':text, fence:text, input:text,
  replay:{ type:'boolean' }, set:{ type:'string', multiple:true }
} as const

function parse(argv:string[]) {
  let parsed
  try { parsed = parseArgs({ args:argv, options, allowPositionals:true, tokens:true }) }
  catch { check(false, 'Unknown option or missing option value. Credentials are never accepted as arguments. See --help') }
  const seen = new Set<string>()
  for (const token of parsed.tokens) if (token.kind === 'option' && token.name !== 'set') {
    check(!seen.has(token.name), `--${token.name} is repeated`)
    seen.add(token.name)
  }
  return parsed
}
function integer(raw:string|undefined, name:string, low:number, high:number, fallback?:number) {
  if (raw === undefined) return fallback
  check(/^\d{1,16}$/.test(raw) && Number(raw) >= low && Number(raw) <= high, `--${name} must be an integer from ${low} to ${high}`)
  return Number(raw)
}
function cursorOption(raw:string|undefined, name:string) {
  check(raw && raw.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(raw), `--${name} must be a cursor returned by brief or changes`)
  return raw
}
async function inputText(path:string) {
  const chunks:Buffer[] = []
  let size = 0
  try {
    for await (const chunk of path === '-' ? process.stdin : createReadStream(path)) {
      size += chunk.length
      if (size > 65536) break
      chunks.push(chunk)
    }
  } catch { check(false, '--input cannot be read') }
  check(size <= 65536, 'Command input exceeds 64 KiB')
  try { return new TextDecoder('utf-8', { fatal:true }).decode(Buffer.concat(chunks)) }
  catch { check(false, 'Command input must be valid UTF-8') }
}

interface Result { data:unknown; attempts?:number; idempotency_key?:string; request_sha256?:string }
interface Session { command:string|null; token:string; sent:boolean; identity:Partial<Result> }
type Values = ReturnType<typeof parse>['values']

async function perform(name:string, argument:string, values:Values, env:Env, session:Session):Promise<Result> {
  if (name === 'new-key') return { data:{ key:randomUUID() } }
  checkRuntime(env)
  const connection:Connection = { url:apiUrl(env), timeoutMs:integer(values['timeout-ms'], 'timeout-ms', 100, 60000, 10000)!,
    retries:integer(values.retries, 'retries', 0, 5, 2)! }
  const health = (path:string) => call(connection, { path, accept:isHealth, unversioned:true })
  if (name === 'ready') {
    const { value, attempts } = await health('/ready')
    return { data:value, attempts }
  }
  if (name === 'status') {
    const data:{ health:unknown; ready:unknown } = { health:null, ready:null }
    try {
      data.health = (await health('/health')).value
      data.ready = (await health('/ready')).value
    } catch (error) {
      if (error instanceof Failure) error.data = data
      throw error
    }
    return { data }
  }

  const base = `/v1/workspaces/${scoped(env, 'AC_WORKSPACE_ID')}/`
  const token = session.token = bearer(env)
  const send = async <T>(path:string, accept?:Request['accept'], extra:Partial<Request> = {}) => {
    session.sent = true
    const { value, attempts } = await call<T>(connection,
      { path:base + path, accept, ...extra, headers:{ authorization:'Bearer ' + token, ...extra.headers } })
    return { data:value, attempts }
  }
  if (name === 'next-ready') return send('next-ready', isReadyTask)
  if (name === 'task' || name === 'checkpoint') {
    check(identifier.test(argument), 'task_id must be a valid identifier')
    const [path, accept] = name === 'task' ? ['', isTask] as const : ['/checkpoint', isCheckpoint] as const
    return send<Task>(`tasks/${argument}${path}`, value => accept(value) && value.task_id === argument)
  }
  if (name === 'command') {
    check(Object.hasOwn(operations, argument), 'Unknown operation, or one which core-mvp-1 does not serve. See --help')
    const operation = operations[argument]
    check(values.key && idempotencyKey.test(values.key),
      '--key must have 16 to 128 letters, digits, _ or -. Create one with new-key and keep it for replays')
    check(!(values.input !== undefined && values.set), 'Use either --input or --set')
    check(values.task === undefined || identifier.test(values.task), '--task must be a valid identifier')
    const target = { task:values.task, version:integer(values['expected-version'], 'expected-version', 1, Number.MAX_SAFE_INTEGER),
      fence:integer(values.fence, 'fence', 1, Number.MAX_SAFE_INTEGER) }
    const input = values.input !== undefined ? parseInput(await inputText(values.input)) : parseFields(operation, values.set ?? [])
    const body = buildCommand(argument, target, input)
    session.identity = { idempotency_key:values.key, request_sha256:createHash('sha256').update(body).digest('hex') }
    const result = await send('commands', value => isReceipt(value) && (!target.task || value.task_id === target.task),
      { body, replay:values.replay, expectedVersion:target.version, headers:{ 'idempotency-key':values.key } })
    return { ...result, ...session.identity }
  }

  const headers = { 'x-consumer-id':scoped(env, 'AC_CONSUMER_ID') }
  if (name === 'brief') return send('brief', isBrief, { headers })
  if (name === 'ack') return send('acknowledgments', undefined, { headers, body:JSON.stringify({ cursor:cursorOption(values.cursor, 'cursor') }) })

  let cursor = cursorOption(values.after, 'after')
  const limit = String(integer(values.limit, 'limit', 1, 200, 50))
  const pages = integer(values.pages, 'pages', 1, 20, 1)!
  const events:Event[] = []
  for (let page = 1; ; page++) {
    const { data } = await send<Page>('changes?' + new URLSearchParams({ after:cursor, limit }), isPage, { headers })
    if (data.has_more && data.cursor === cursor) {
      throw new Failure('invalid_response', 'The service returned more events without advancing the cursor', exits.internal)
    }
    events.push(...data.events)
    cursor = data.cursor
    if (!data.has_more || page === pages) {
      const collected:Page = { events, cursor, has_more:data.has_more }
      return { data:name === 'activity' ? summarizeActivity(collected) : collected }
    }
  }
}

function explain(error:Failure, outcome:Outcome) {
  const { details } = error
  const lines = [`error ${error.code}: ${error.message}`]
  if (details.http_status) lines.push(`HTTP ${details.http_status}${details.trace_id ? ', trace ' + details.trace_id : ''}`)
  if (details.current_version) lines.push(`Current version is ${details.current_version}. Read the task before deciding again.`)
  if (details.missing?.length) lines.push('Missing: ' + details.missing.join(', '))
  if (details.retry_after_seconds !== undefined) lines.push(`Retry after ${details.retry_after_seconds} seconds.`)
  if (error.exit === exits.cursor) lines.push('Read a new brief, review it, then continue from its cursor.')
  if (outcome === 'unknown') {
    lines.push('OUTCOME UNKNOWN: the write may have been applied. Replay the unchanged request with the same key and session, adding --replay to a command.',
      'If the replay is refused too, read the task or changes to see whether the write took effect.')
  }
  if (outcome === 'no_effect') {
    lines.push('This call changed nothing. It does not settle an earlier unknown outcome for the same request.')
  }
  return lines
}

const writing = (command:string|null) => command === 'command' || command === 'ack'

/** Returns the exit code, and the code to use instead if a success could not be written out. */
export async function run(argv:string[], env:Env) {
  const session:Session = { command:argv.find(argument => Object.hasOwn(commands, argument)) ?? null, token:'', sent:false, identity:{} }
  const code = await report(argv, env, session)
  stopIntercepting()
  return { code, unwritten:code !== exits.ok ? code : session.sent && writing(session.command) ? exits.unknown : exits.internal }
}
async function report(argv:string[], env:Env, session:Session) {
  const asJson = argv.includes('--json')
  // Every byte of output passes here, so a reflected bearer cannot escape.
  const write = (stream:NodeJS.WriteStream, line:string) =>
    stream.write((session.token ? line.replaceAll(session.token, '[redacted]') : line) + '\n')
  try {
    const { values, positionals } = parse(argv)
    if (values.help) { process.stdout.write(help); return exits.ok }
    if (values.version) { write(process.stdout, metadata.version); return exits.ok }
    const [name, argument] = positionals
    session.command = null
    check(name && Object.hasOwn(commands, name), 'Unknown or missing command. See --help')
    session.command = name
    const definition = commands[name]
    check(positionals.length === (definition.argument ? 2 : 1), `${name} takes ${definition.argument ?? 'no argument'}`)
    for (const option of Object.keys(values)) check(definition.options.includes(option), `${name} does not take --${option}`)
    const { data, ...rest } = await perform(name, argument, values, env, session)
    // A long read can block on a stalled reader and must stay easy to stop. A write keeps its short report protected.
    if (!writing(name)) stopIntercepting()
    write(process.stdout, asJson ? json({ schema:'agent-commons-cli/1', command:name, ok:true, data, ...rest }) : human(name, data))
    return exits.ok
  } catch (caught) {
    const { command, sent } = session
    const isWrite = writing(command)
    if (!isWrite) stopIntercepting()
    // Unexpected errors can quote input or headers, so only their class is reported.
    // After a write was started, such an error cannot claim that nothing happened.
    const error = caught instanceof Failure ? caught
      : new Failure('internal_error', 'Unexpected client error (' + (caught as Error)?.constructor?.name + ')',
        isWrite && sent ? exits.unknown : exits.internal, isWrite && sent ? 'unknown' : null)
    const outcome = error.outcome ?? (isWrite ? 'no_effect' : null)
    for (const line of explain(error, outcome)) write(process.stderr, json(line).slice(1, -1).replaceAll('\\"', '"'))
    if (asJson) write(process.stdout, json({ schema:'agent-commons-cli/1', command, ok:false, data:error.data ?? null,
      error:{ code:error.code, message:error.message, exit_code:error.exit, outcome, ...error.details }, ...session.identity }))
    else if (error.data) write(process.stdout, human(command!, error.data))
    return error.exit
  }
}
