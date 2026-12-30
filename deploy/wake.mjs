// Starts the program of a worker when the core has work for it and it does not already run. One service for each computer
// and user, off until somebody starts it. It only reads from the core: it never claims, acknowledges or renews anything.
// What it starts comes from a private local file, never from the core. While nothing happens, no model is asked.
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { apiUrl, bearer, checkRuntime } from '../src/cli/config.ts'
import { exits, Failure } from '../src/cli/failure.ts'
import { call } from '../src/cli/http.ts'
import { identifier, isTimestamp } from '../src/cli/operations.ts'
import { isBrief, isPage, isReadyTask, isTask } from '../src/cli/responses.ts'
import { NoAnswer, exists, identity, locked, processes, runs, saveJson } from './process.mjs'
import { enrollmentKey, hostRequest, validDispatch, verifiedWork } from './wake-host.mjs'

process.umask(0o077)
const USAGE = `usage: agent-commons wake run --dir /absolute/path
       agent-commons wake status --dir /absolute/path [--json]
       agent-commons wake pause|resume --dir /absolute/path [--worker NAME]`
// A program ends with this if its provider is not available now, for example without quota. The other one comes from
// agent-commons pool, if there was no room in time.
const NOT_NOW = 80, NO_ROOM = 69
// A process group number alone is never ownership, especially across a reboot.
function bootSession() {
  try {
    if (process.platform === 'linux') return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    if (process.platform === 'darwin') return execFileSync('/usr/sbin/sysctl', ['-n','kern.bootsessionuuid'], { encoding:'utf8', stdio:['ignore','pipe','ignore'] }).trim()
  } catch {}
  return null
}
const boot = bootSession(), instance = randomUUID()
// Monotonic across service restarts on this boot. os.uptime rounds to whole seconds on Darwin.
const monotonicSeconds = () => Number(process.hrtime.bigint()) / 1e9
const HOUR = 3600_000, DAY = 24 * HOUR, OUTPUT_LIMIT = 10 * 2 ** 20
class Refused extends Error {}
const refuse = reason => { throw new Refused(reason) }

let dir
const at = name => join(dir, name)
const nameRule = /^[a-z0-9][a-z0-9._-]{0,63}$/

// ---- What the user wrote
const amounts = { look_seconds: 3, brief_seconds: 12, idle_seconds: 300, retry_seconds: 30, retry_max_seconds: 3600, refused_seconds: 60, starts_per_hour: 30, starts_per_day: 200 }
const workerAmounts = { max_minutes: 120, starts_per_hour: 12, starts_per_day: 60 }
const fields = (value, known, where) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse(`${where} must be an object`)
  for (const key of Object.keys(value)) if (!known.includes(key)) refuse(`${where} has an unknown field ${key}`)
}
const amountsOf = (value, defaults, where) => Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => {
  const amount = value[key] ?? fallback
  if (typeof amount !== 'number' || !(amount > 0 && amount <= 1e6)) refuse(`${key} of ${where} must be a positive number`)
  return [key, amount]
}))
const isText = value => typeof value === 'string' && value !== '' && !value.includes('\0')
function parseConfig(text) {
  let value
  try { value = JSON.parse(text) } catch { refuse('wake.json is not valid JSON') }
  fields(value, ['api_url', 'workers', ...Object.keys(amounts)], 'wake.json')
  let url
  try { url = apiUrl({ AC_API_URL: isText(value.api_url) ? value.api_url : 'missing' }) } catch (error) { refuse(error.message.replace('AC_API_URL', 'api_url')) }
  if (!Array.isArray(value.workers) || value.workers.length > 64) refuse('workers must be a list of at most 64')
  const names = new Set(), tokens = new Set()
  const workers = value.workers.map(worker => {
    fields(worker, ['name', 'enabled', 'event_hints', 'workspace_id', 'project_id', 'consumer_id', 'token_file', 'cwd', 'command', 'env', 'provider', 'dispatch', ...Object.keys(workerAmounts)], 'a worker')
    const { name } = worker, env = worker.env ?? [], provider = worker.provider ?? name
    if (!isText(name) || !nameRule.test(name)) refuse('the name of a worker consists of up to 64 small letters, digits, dots, underscores and hyphens')
    if ('dispatch' in worker) refuse('host dispatch is unavailable in local wake')
    if ('event_hints' in worker && worker.event_hints !== false) refuse('event_hints must be false in local wake')
    if (names.has(name)) refuse(`${name} is there twice`)
    if (typeof (worker.enabled ?? false) !== 'boolean') refuse(`enabled of ${name} must be true or false`)
    for (const key of ['workspace_id', 'project_id', 'consumer_id']) if (!isText(worker[key]) || !identifier.test(worker[key])) refuse(`${key} of ${name} is no identifier`)
    if (!isText(worker.token_file) || !isAbsolute(worker.token_file)) refuse(`token_file of ${name} must be an absolute path`)
    if (tokens.has(worker.token_file)) refuse(`the token_file of ${name} already belongs to another one. A session is for one worker`)
    if (!isText(worker.cwd) || !isAbsolute(worker.cwd) || !statSync(worker.cwd, { throwIfNoEntry: false })?.isDirectory()) refuse(`cwd of ${name} must be the absolute path of a directory`)
    if (!Array.isArray(worker.command) || !worker.command.length || !worker.command.every(part => typeof part === 'string' && !part.includes('\0')) || !worker.command[0]) refuse(`command of ${name} must be a list of a program and its arguments`)
    if (!Array.isArray(env) || !env.every(key => isText(key) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/^(AC_|PG)/.test(key))) refuse(`env of ${name} must be a list of names of variables, without AC_ and PG ones`)
    if (!isText(provider) || !nameRule.test(provider)) refuse(`provider of ${name} must be a short name`)
    names.add(name); tokens.add(worker.token_file)
    return { ...worker, enabled: worker.enabled ?? false, env, provider, ...amountsOf(worker, workerAmounts, name) }
  })
  return { url, workers, ...amountsOf(value, amounts, 'wake.json') }
}
// Checked as an opened file, because a path can change in between.
function readOwn(name) {
  let file
  try { file = openSync(at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch { refuse(`${name} cannot be opened, or is a link`) }
  try {
    const st = fstatSync(file)
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.size > 2 ** 20) refuse(`${name} must be a small file of this user with mode 0600`)
    return readFileSync(file, 'utf8')
  } finally { closeSync(file) }
}
function open() {
  if (!dir || !isAbsolute(dir)) refuse('--dir needs the absolute path of the directory of this service')
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (!st?.isDirectory() || realpathSync(dir) !== dir || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700) refuse('a private 0700 directory of this user is required, without links in its path')
  return parseConfig(readOwn('wake.json'))
}

// ---- What the service remembers. A restart changes nothing about it.
const DAMAGED = Symbol('damaged')
function load(name, fallback, sound) {
  if (!existsSync(at(name))) return fallback
  try { const value = JSON.parse(readFileSync(at(name), 'utf8')); return sound(value) ? value : DAMAGED } catch { return DAMAGED }
}
const isTime = value => Number.isFinite(value) && value >= 0
const runId = /^[a-f0-9]{32}$/
const owned = run => at('groups-' + run.id)
const isRun = run => run === null || Number.isInteger(run?.group) && run.group > 1 && isText(run.group_identity?.started) && isText(run.key) && isText(run.task) && isTime(run.at) &&
  (run.id === undefined ? /^result-[0-9a-f]{8}$/.test(run.result) :
    runId.test(run.id) && run.result === 'result-' + run.id && run.group_identity.pid === run.group &&
    isText(run.workspace_id) && isText(run.actor) && Number.isFinite(run.max_minutes) && run.max_minutes > 0)
const freshWorker = () => ({ run: null, failures: 0, wait_from: 0, wait_until: 0, wait_key: null, kind: null, why: null, paused: false })
// A vanished wrapper cannot vouch for the command's outcome. Keep the existing
// journal as the hold, including records from before this check was introduced.
const unresolved = state => !!state.dispatch || !!state.unreconciled_exit || state.last_exit?.code === null
const missingResult = 'missing command result, awaiting reconciliation'
function loadWorker(name) {
  const state = load(`worker-${name}.json`, freshWorker(), v => v && 'run' in v && isRun(v.run) && isTime(v.failures) && isTime(v.wait_until))
  if (state === DAMAGED) return state
  if ('dispatch' in state && (state.run || !validDispatch(state.dispatch) ||
      state.dispatch.scope.actor_id !== state.owner || state.dispatch.scope.workspace_id !== state.workspace_id ||
      state.dispatch.scope.provider !== state.provider)) return DAMAGED
  for (const result of [state.last_exit, state.run?.ended]) {
    if (result == null) continue
    if (typeof result !== 'object' || Array.isArray(result)) return DAMAGED
    if (!Number.isInteger(result.code) || result.code < 0 || result.code > 255) result.code = null
  }
  // An older service could start B after losing A's result. B overwrote the
  // actor, so retain A independently before settlement replaces last_exit.
  if (state.run && state.last_exit?.code === null && !state.unreconciled_exit) {
    const scope = typeof state.wait_scope === 'string' ? state.wait_scope.split(' ') : []
    state.unreconciled_exit = { ...state.last_exit, wait_until: state.wait_until,
      workspace_id: scope.length === 4 && validId(scope[1]) ? scope[1] : null }
  }
  return state
}
const loadProvider = name => load(`provider-${name}.json`, { failures: 0, wait_from: 0, wait_until: 0 }, v => v && isTime(v.failures) && isTime(v.wait_until) && isTime(v.wait_from))
// Without the list after a first start, nobody knows how many there were.
const loadStarts = () => existsSync(at('starts.json')) || !existsSync(at('log.jsonl')) ? load('starts.json', [], v => Array.isArray(v) && v.every(s => isTime(s?.at) && isText(s.worker))) : DAMAGED
// Preserve the remaining delay across a backwards clock step on the same boot.
const delay = (now, ms) => ({ wait_from: ms ? now : 0, wait_until: ms ? now + ms : 0,
  wait_boot: boot, wait_instance: instance, wait_since: monotonicSeconds(), wait_deadline: ms ? monotonicSeconds() + ms / 1000 : 0 })
const waits = state => {
  const now = Date.now()
  if (now >= state.wait_until) return false
  if (state.wait_instance === instance || boot && state.wait_boot === boot) {
    // Interim journals used whole seconds of OS uptime. Do not mix clock origins.
    return !Number.isFinite(state.wait_deadline) || monotonicSeconds() < state.wait_deadline
  }
  return now >= state.wait_from
}
const isPaused = name => existsSync(at('pause')) || existsSync(at(`pause-worker-${name}`))
const note = entry => appendFileSync(at('log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600, flush: true })

function overLimit(config, worker, starts, actor) {
  if (starts === DAMAGED) return { why: 'starts.json is missing or damaged, so nothing starts', next_at: null }
  const now = Date.now()
  for (const [limits, list, whose] of [[worker, starts.filter(s => s.worker === worker.name || actor && s.actor === actor && s.workspace_id === worker.workspace_id), ''], [config, starts, ' of all workers']])
    for (const [key, span, words] of [['starts_per_hour', HOUR, 'starts per hour'], ['starts_per_day', DAY, 'starts per day']]) {
      const within = list.map(s => s.at).filter(at => at > now - span).sort((a, b) => a - b), limit = Math.floor(limits[key])
      if (within.length >= limit) return { why: `has used the ${limit} ${words}${whose}`, next_at: limit ? within[within.length - limit] + span : null }
    }
  return null
}

// ---- What the core has for a worker
const request = (config, worker, path, accept) => call({ url: config.url, timeoutMs: 5000, retries: 0 }, {
  path: `/v1/workspaces/${worker.workspace_id}/${path}`, accept,
  headers: { authorization: 'Bearer ' + bearer({ AC_TOKEN_FILE: worker.token_file }), 'x-consumer-id': worker.consumer_id }
}).then(({ value }) => value)
const work = (reason, task, more = {}) => ({ reason, task: task.task_id, version: task.version, key: `${reason} ${task.task_id} ${task.version}`, ...more })
// A brief also shows own open work and offers.
const askBrief = (config, worker) => request(config, worker, 'brief', isBrief)
function fromBrief({ primary, notices, can_execute, coverage }, worker) {
  if (coverage !== 'current' || notices.some(n => n.kind === 'stop') ||
      (primary && primary.project_id !== worker.project_id) ||
      (primary?.active_fence && (!can_execute || primary.state !== 'active' || !(Date.parse(primary.lease_expires_at) > Date.now()))))
    return { reason: null, kind: 'authority', why: 'the current brief does not confirm eligibility' }
  if (primary?.active_fence) return work('open', primary, { lease_until: Date.parse(primary.lease_expires_at), check_at: Date.parse(primary.next_check_at) || 0 })
  if (worker.dispatch) {
    const offers = notices.filter(n => n.kind === 'offer')
    if (offers.length !== 1 || offers[0].summary !== 'acked')
      return { reason: null, kind: 'authority', why: 'waiting for a single acknowledged invitation' }
    return { reason: 'acked', task: offers[0].reference_id, invitation: offers[0].notice_id, key: 'acked ' + offers[0].notice_id }
  }
  const offer = notices.find(notice => notice.kind === 'offer' && ['offered', 'handoff'].includes(notice.summary))
  if (offer) return { reason: 'offer', task: offer.reference_id, key: `offer ${offer.notice_id} ${offer.summary}` }
  if (primary?.state === 'ready') return work('ready', primary)
  return primary ? { reason: null, kind: 'authority', why: `holds ${primary.task_id} without authority, a coordinator has to settle it` } : null
}
async function fromQueue(config, worker) {
  const { task } = await request(config, worker, 'next-ready', isReadyTask)
  return task?.state === 'ready' && task.project_id === worker.project_id ? work('ready', task) : null
}

// ---- One program
const inherited = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR']
const signalGroup = (run, signal) => { try { process.kill(-run.group, signal) } catch {} }
async function launch(config, worker, state, found, actor, configText) {
  const id = randomUUID().replaceAll('-', ''), result = 'result-' + id, output = `output-${worker.name}.log`
  const env = Object.fromEntries([...inherited, ...worker.env].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  Object.assign(env, { AC_API_URL: config.url.origin, AC_WORKSPACE_ID: worker.workspace_id, AC_CONSUMER_ID: worker.consumer_id, AC_TOKEN_FILE: worker.token_file,
    AC_WAKE_REASON: found.reason, AC_WAKE_RETRY_AT_FILE: at(result + '.retry-at') })
  // A pool may create its own group outside the shell's group. It records that group here before releasing its gate.
  mkdirSync(owned({ id }), { mode: 0o700 })
  env.AC_WAKE_GROUPS = owned({ id })
  const log = openSync(at(output), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  // The shell waits until its number is noted, so a service that dies before that has started nothing. At the end it leaves the
  // exit code in a file, for a service that was away.
  // Only the detached session leader clears its own remaining foreground group on normal exit.
  // This avoids signalling a bare, potentially recycled group number after that leader is gone.
  const script = 'read -r go <&3 && [ "$go" = go ] || exit 1; exec 3<&-; result=$1; shift; "$@"; code=$?; echo "$code" > "$result.new" && mv "$result.new" "$result"; trap "" TERM; kill -TERM 0; exit "$code"'
  let child
  try { child = spawn('/bin/sh', ['-c', script, 'wake', at(result), ...worker.command], { cwd: worker.cwd, env, stdio: ['ignore', log, log, 'pipe'], detached: true }) } finally { closeSync(log) }
  child.on('error', () => {})
  child.stdio[3].on('error', () => {})
  child.unref()
  if (!child.pid) return false
  try {
    const group_identity = await identity(child.pid)
    if (!group_identity) throw new NoAnswer('it ended at once')
    if (configText !== readOwn('wake.json')) throw new NoAnswer('wake configuration changed')
    const now = Date.now()
    // Noted before the program may start, so that no start is ever missing.
    saveJson(dir, 'starts.json', [...loadStarts().filter(s => s.at > now - DAY), { at: now, worker: worker.name, workspace_id: worker.workspace_id, actor }])
    state.owner = actor; state.workspace_id = worker.workspace_id; state.provider = worker.provider
    state.run = { id, boot, instance, scope: hintScope(config, worker), workspace_id: worker.workspace_id, project_id: worker.project_id,
      consumer_id: worker.consumer_id, version: found.version ?? null, lease_until: found.lease_until ?? null, max_minutes: worker.max_minutes, began: monotonicSeconds(),
      group: child.pid, group_identity, at: now, key: found.key, reason: found.reason, task: found.task, result, provider: worker.provider, actor, gap: false }
    state.why = state.kind = null
    saveJson(dir, `worker-${worker.name}.json`, state)
    note({ event: 'started', run_id: id, worker: worker.name, reason: found.reason, task: found.task })
  } catch (error) { state.run = null; child.stdio[3].destroy(); throw error } // It ends without starting anything.
  child.stdio[3].end('go\n')
  return true
}
function matches(p, recorded) {
  return p.pid === recorded.pid && (p.boot && recorded.boot ? p.boot === recorded.boot :
    Date.parse(p.started + ' UTC') === Date.parse(recorded.started + ' UTC'))
}
// A queue's note can disappear as soon as the queue thinks its command has ended.
// Keep a separate run-scoped receipt for every nested group until wake settles.
function ownership(run, all) {
  const epoch = run.boot ?? run.group_identity.boot?.split(':')[0]
  if (boot && epoch && boot !== epoch) return []
  // No pre-upgrade record proves whether a detached queue child is still alive.
  if (!run.id || (run.instance !== instance && (!epoch || !boot))) return null
  const groups = [run]
  try {
    for (const file of readdirSync(owned(run))) {
      if (!file.endsWith('.json')) continue // saveJson temporary, still behind the launch gate
      const entry = JSON.parse(readOwn(join('groups-' + run.id, file)))
      if (entry.id !== run.id || !Number.isSafeInteger(entry.group) || entry.group <= 1 ||
        file !== 'group-' + entry.group + '.json' || entry.group_identity?.pid !== entry.group ||
        !isText(entry.group_identity.started)) return null
      groups.push(entry)
    }
  } catch { return null }
  const live = []
  for (const group of groups) {
    const members = all.filter(p => p.group === group.group)
    if (!members.length && exists(-group.group)) return null // created during the process snapshot
    if (!members.some(p => !p.ended)) continue
    const leader = members.find(p => p.pid === group.group)
    if (leader && !matches(leader, group.group_identity)) {
      if (leader.boot && group.group_identity.boot) continue // proven reuse
      return null
    }
    // A leaderless group may be unrelated even on this boot. Require a member witnessed
    // while we still had the leader, before sending any further signals or retrying.
    if (!leader && !members.some(p => run.witnesses?.[group.group]?.some(saved => matches(p, saved)))) return null
    live.push(group)
  }
  return live
}
function readResult(run) {
  const read = name => { try { return readFileSync(at(name), 'utf8').trim() } catch { return null } }
  const code = read(run.result), time = Date.parse(read(run.result + '.retry-at') ?? '')
  return { code: /^(0|[1-9]\d{0,2})$/.test(code ?? '') && Number(code) <= 255 ? Number(code) : null,
    retry_at: time > Date.now() && time < Date.now() + 14 * DAY ? time : null }
}

// ---- The service
// All workers of a project share one look at its changes. Only what changed is looked at more closely, so the number of
// requests hardly depends on the number of workers. One worker at a time is also asked without a reason, because a source
// or an expiry can make work possible without an event.
const OBSERVATIONS = new Set(['claim', 'checkpoint', 'release', 'block', 'accept_handoff'].map(name => 'task.' + name))
const PAGES = 20
const ADDRESSED = /^task\.(assign|reserve_next|ack_offer|admit|retire_invitation|offer_handoff|decline_handoff|settle_expired)$/
const REVIEW = new Set(['review.requested','review.accepted','review.rejected'])
const hintScope = (config, worker) => [config.url.origin,worker.workspace_id,worker.project_id,worker.consumer_id].join(' ')
const validId = value => typeof value === 'string' && identifier.test(value)
const isHintPage = value => validId(value?.cursor) && typeof value.has_more === 'boolean' &&
  Array.isArray(value.events) && value.events.length <= 100 && value.events.every(e =>
    e?.version === 1 && validId(e.event_id) && validId(e.entity_id) && isTimestamp(e.recorded_at) &&
    typeof e.kind === 'string' && typeof e.category === 'string' && typeof e.priority === 'string')
const triggersBrief = e => (e.kind === 'contact.queued' && e.category === 'contact' && e.priority === 'normal') ||
  (REVIEW.has(e.kind) && e.category === 'review' && e.priority === 'high')
const isWorkerIdentity = v => v?.role === 'worker' && [v.actor_id,v.consumer_id,v.session_id,v.workspace_id,v.project_id].every(validId) && isTimestamp(v.expires_at)
const projectOf = worker => worker.workspace_id + ' ' + worker.project_id

async function serve() {
  let text = readOwn('wake.json'), config = parseConfig(text), stopping = false, wake = () => {}
  const states = new Map(), projects = new Map(), actors = new Map(), refused = new Map()
  // Workers to look at closely, because something about themselves has changed.
  const due = new Set()
  const readers = new Map()
  function connection(worker) {
    if (!readers.has(worker.name)) readers.set(worker.name, { failures: 0, wait_until: 0 })
    return readers.get(worker.name)
  }
  const positions = load('positions.json', {}, v => v && typeof v === 'object' && Object.values(v).every(p => isText(p?.cursor) && isText(p.reader)))
  const seen = positions === DAMAGED ? {} : positions
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopping = true; wake() })
  const backoff = failures => Math.min(config.retry_seconds * 2 ** Math.min(failures - 1, 30), config.retry_max_seconds) * 1000
  const save = (worker, state) => saveJson(dir, `worker-${worker.name}.json`, state)
  const say = (worker, state, kind, why) => { if (state.why !== why) { Object.assign(state, { kind, why }); save(worker, state) } }
  const wait = (state, ms, key, kind, why) => Object.assign(state, { ...delay(Date.now(), ms), wait_key: key, kind, why })
  const busyWith = test => [...states.values()].some(state => state !== DAMAGED && state.run && test(state.run))
  // watch() runs for every project before any network read. A slow feed must not
  // postpone the provider hold until its project finishes settling the exit.
  const unavailable = provider => {
    const report = loadProvider(provider)
    return report === DAMAGED || report.failures || waits(report) ||
      busyWith(run => run.provider === provider && run.ended?.code === NOT_NOW)
  }
  // Restore every run, even if its configuration entry was removed while the service was down.
  for (const file of readdirSync(dir)) {
    const name = /^worker-(.+)\.json$/.exec(file)?.[1]
    if (name && nameRule.test(name)) { states.set(name, loadWorker(name)); due.add(name) }
  }
  // Serialize starts by the actor returned by the core. Neither a name nor a path identifies a worker.
  function conflict(worker, actor, found) {
    for (const [name, other] of states) {
      if (name === worker.name) continue
      if (other === DAMAGED) return 'another worker record is damaged'
      const pending = other.dispatch?.scope
      if (pending && pending.workspace_id === worker.workspace_id &&
          (pending.actor_id === actor || pending.task_id === found.task || pending.invitation_id === found.invitation))
        return 'prior host dispatch requires reconciliation'
      // Resource ownership is workspace-wide. A changed version, launch reason,
      // elapsed minute or different worker name cannot prove the old run stopped.
      if (other.run && (!other.run.workspace_id || other.run.workspace_id === worker.workspace_id &&
          (other.run.actor === actor || other.run.task === found.task)))
        return 'a program of this worker or task is still being supervised'
      const prior = other.unreconciled_exit
      if (prior && (!prior.workspace_id || prior.workspace_id === worker.workspace_id)) return missingResult
      if (other.last_exit?.code === null && (!other.workspace_id || other.workspace_id === worker.workspace_id &&
          (!other.owner || !other.last_exit.task || other.owner === actor || other.last_exit.task === found.task)))
        return missingResult
      if (other.owner === actor && other.workspace_id === worker.workspace_id && other.provider && worker.provider !== other.provider) {
        if (unavailable(other.provider)) return 'the same worker is waiting for its provider'
      }
      if (other.owner === actor && other.workspace_id === worker.workspace_id && waits(other) && (!other.wait_key || other.wait_key === found.key))
        return 'the same worker is still waiting after another attempt'
    }
  }
  // Starts happen one after another, because each one counts for the next.
  let turn = Promise.resolve()
  const oneByOne = action => { const result = turn.then(action); turn = result.catch(() => {}); return result }

  // Runs action, and says what is wrong if the core refuses or is away. Then the answer is undefined.
  async function guard(worker, state, action, counter = 'failures') {
    const link = connection(worker)
    try { const value = await action(); link[counter] = 0; return value } catch (error) {
      if (!(error instanceof Failure)) throw error
      if (stopping) return
      due.add(worker.name)
      if (worker.event_hints && [401,403,404].includes(error.details.http_status)) {
        refused.set(worker.name, Infinity)
        state.reader_refused = hintScope(config, worker)
        save(worker, state)
        say(worker, state, 'refused', 'the optional event reader or its scope is unavailable, check configuration')
      } else if (error.exit === exits.invalid || [401, 403].includes(error.details.http_status)) {
        refused.set(worker.name, performance.now() + config.refused_seconds * 1000)
        say(worker, state, 'refused', error.exit === exits.invalid ? `token_file: ${error.message.replace('AC_TOKEN_FILE', 'it')}` : 'its session is refused, it needs a new one')
      } else {
        if (link.wait_until <= performance.now()) {
          link[counter] = Math.min((link[counter] ?? 0) + 1, 10)
          link.wait_until = performance.now() + Math.min(config.look_seconds * 2 ** link[counter], 30) * 1000
        }
        say(worker, state, 'core', 'the core cannot be reached or does not answer properly')
      }
    }
  }
  const mayAsk = worker => !(worker.event_hints && states.get(worker.name)?.reader_refused === hintScope(config, worker)) &&
    connection(worker).wait_until <= performance.now() && !((refused.get(worker.name) ?? 0) > performance.now())
  // Nobody is asked for whom nothing could start: the core leaves a shown task out for others for a moment.
  function mayStart(worker, state) {
    if (unresolved(state)) return false
    if (isPaused(worker.name)) { if (!state.paused) { state.paused = true; save(worker, state) } return false }
    if (state.paused) {
      // Explicit local pause/resume permits a new scope check. It cannot grant access.
      delete state.reader_refused
      refused.delete(worker.name)
      state.paused = false
      if (state.kind === 'refused') state.kind = state.why = null
      save(worker, state)
      due.add(worker.name)
    }
    if (!worker.enabled || waits(state) && !state.wait_key) return false
    if (state.wait_until && !waits(state)) { wait(state, 0, null, null, null); save(worker, state); due.add(worker.name) }
    if (unavailable(worker.provider) || overLimit(config, worker, loadStarts(), actors.get(worker.name))) { due.add(worker.name); return false }
    if (state.owner && state.workspace_id === worker.workspace_id && state.provider && state.provider !== worker.provider) {
      if (unavailable(state.provider)) {
        say(worker, state, 'authority', 'the same worker is waiting for its provider')
        return false
      }
    }
    return true
  }

  // Reads what changed in a project and notes for running programs what they did there.
  async function follow(project, members) {
    const view = projects.get(project), news = { any: false, addressed: false }
    const reader = members.find(({ worker }) => worker.name === seen[project]?.reader &&
      seen[project].scope === hintScope(config,worker) && mayAsk(worker))
    const restart = () => {
      if (seen[project]) view.moved = true
      delete seen[project]
      for (const { worker, state } of members) if (state.run && !state.run.gap) { state.run.gap = true; save(worker, state) }
      return null
    }
    if (!reader) return restart()
    for (let page = 0; page < PAGES; page++) {
      const { cursor } = seen[project]
      const answer = await guard(reader.worker, reader.state, () => request(config, reader.worker, `changes?limit=200&after=${encodeURIComponent(cursor)}`, isPage)
        .catch(error => { if (error instanceof Failure && error.details.http_status === 410) return 'expired'; throw error }))
      if (answer === 'expired') return restart()
      if (!answer) return null
      // Bound the replay window to the most recent project events. These are scheduling hints,
      // never the host's proof of admission or a confirmed checkpoint.
      const recent = new Set(Array.isArray(seen[project].recent) ? seen[project].recent : [])
      for (const event of answer.events) {
        if (recent.has(event.event_id)) continue
        recent.add(event.event_id)
        if (REVIEW.has(event.kind)) { news.addressed = true; continue }
        if (!event.kind.startsWith('task.')) continue
        news.any = true
        if (ADDRESSED.test(event.kind)) news.addressed = true
        if (!OBSERVATIONS.has(event.kind)) continue
        for (const { worker, state } of members) {
          const run = state.run, recorded = Date.parse(event.recorded_at)
          if (!run || run.scope !== hintScope(config,worker) || run.actor !== event.actor_id || run.workspace_id !== worker.workspace_id ||
              run.project_id !== worker.project_id || run.consumer_id !== worker.consumer_id ||
              event.event_id === run.observation?.event_id || recorded < run.at ||
              recorded < run.observation?.at || (event.entity_id === run.task && event.entity_version < run.version) ||
              (event.entity_id === run.observation?.task && event.entity_version < run.observation.version)) continue
          run.observation = { task: event.entity_id, version: event.entity_version, kind: event.kind, event_id: event.event_id, at: recorded }
          save(worker, state)
        }
      }
      if (answer.events.length) { seen[project].recent = [...recent].slice(-256); view.moved = true }
      if (answer.cursor !== cursor) { seen[project].cursor = answer.cursor; view.moved = true }
      if (!answer.has_more) return news
    }
    return news
  }

  // Keep the command outcome separate from activity observed on the project feed.
  function settle(worker, state) {
    const { run } = state, { code, outcome, retry_at } = run.ended
    // A gap or a missing task cannot establish progress. The next brief rechecks eligibility.
    const provider = loadProvider(run.provider), file = `provider-${run.provider}.json`
    // Programs that started before the first one said so say nothing new.
    const comparable = provider !== DAMAGED && Number.isFinite(provider.wait_deadline) && (provider.wait_instance === instance || boot && provider.wait_boot === boot)
    const news = provider === DAMAGED || (comparable ? run.began >= provider.wait_since : run.at >= provider.wait_from)
    if (code === NOT_NOW && news) {
      const failures = (provider.failures ?? 0) + 1, now = Date.now()
      saveJson(dir, file, { failures, ...delay(now, Math.max(config.retry_seconds * 1000, retry_at ? retry_at - now : backoff(failures))) })
    }
    if (code === NOT_NOW) wait(state, config.retry_seconds * 1000, null, 'unavailable', 'its provider reported unavailable')
    else if (code === NO_ROOM) wait(state, config.retry_seconds * 1000, null, 'no room', 'there was no room for its program')
    else {
      state.failures++
      if (code === 0) {
        // Recheck the brief for distinct work. A successful process exit does not prove a successful turn.
        state.rested = true
        wait(state, backoff(state.failures), run.key, 'unchanged', 'its program ended without verified work')
      }
      else if (code === null) wait(state, Math.max(config.retry_seconds * 1000, backoff(state.failures)), null, 'unknown', missingResult)
      else wait(state, Math.max(config.retry_seconds * 1000, backoff(state.failures)), null, 'failed', `its program failed (${outcome}, code ${code})`)
    }
    state.wait_scope = run.scope
    state.last_exit = { run_id: run.id, task: run.task, outcome, code, at: run.ended.at, gap: run.gap, observation: run.observation ?? null, evidence_at: null }
    state.run = null
    due.add(worker.name)
    save(worker, state)
    note({ event: 'ended', run_id: run.id, gap: run.gap, observation: run.observation ?? null, worker: worker.name, task: run.task, outcome, code, progress: false, evidence_at: null, seconds: Math.round((run.ended.at - run.at) / 1000) })
    if (run.id) rmSync(owned(run), { recursive: true, force: true })
    rmSync(at(run.result), { force: true }); rmSync(at(run.result + '.retry-at'), { force: true })
  }
  // Notes the end of a program, or ends one that runs too long.
  function watch(worker, state, all) {
    const { run } = state
    // No answer about the processes counts as "still runs".
    if (run.ended || !all) return
    try { if (statSync(at(`output-${worker.name}.log`)).size > OUTPUT_LIMIT) truncateSync(at(`output-${worker.name}.log`)) } catch {}
    const live = ownership(run, all)
    if (!live) return say(worker, state, 'unknown', 'cannot verify the groups of this run')
    if (live.length) {
      const now = monotonicSeconds(), leader = all.some(p => p.pid === run.group && !p.ended) && live.includes(run)
      const seconds = run.began === undefined ? (Date.now() - run.at) / 1000 : now - run.began
      if (run.too_long && run.terminate_at === undefined) run.terminate_at = now
      if (!run.too_long && seconds > (run.max_minutes ?? worker.max_minutes) * 60) {
        run.too_long = Date.now(); run.terminate_at = now; save(worker, state)
      }
      if (!leader && run.orphan_at === undefined) { run.orphan_at = now; save(worker, state) }
      if (leader && !run.too_long) return
      const hard = now >= Math.min((run.terminate_at ?? Infinity) + 10, (run.orphan_at ?? Infinity) + 5)
      const witnesses = Object.fromEntries(live.map(g => [g.group, all.filter(p => !p.ended && p.group === g.group)
        .map(({pid, started, boot}) => ({pid, started, boot}))]))
      if (JSON.stringify(run.witnesses) !== JSON.stringify(witnesses)) { run.witnesses = witnesses; save(worker, state) }
      for (const group of live) signalGroup(group, hard ? 'SIGKILL' : 'SIGTERM')
      return
    }
    const { code, retry_at } = readResult(run)
    run.ended = { at: Date.now(), code, retry_at, outcome: run.too_long ? 'too long' : code === null ? 'killed' : code === NOT_NOW ? 'not now' : code === NO_ROOM ? 'no room' : code ? 'failed' : 'done' }
    save(worker, state)
  }

  // Unlike project changes, the optional /events feed is recipient-specific. Never share
  // a cursor across workers. One bounded page per eligible worker per pass, no inbox or ACK.
  async function hints(worker, state) {
    const scope = hintScope(config, worker)
    const previous = state.feed?.scope === scope ? state.feed : null
    const cursor = validId(previous?.cursor) ? previous.cursor : null
    const page = await guard(worker, state, () => request(config, worker,
      'events?limit=100' + (cursor ? '&after=' + encodeURIComponent(cursor) : ''), isHintPage)
      .catch(error => {
        if (error instanceof Failure && error.details.http_status === 410) return 'expired'
        throw error
      }), 'feedFailures')
    if (!page) return null
    if (page === 'expired') {
      state.feed = null
      save(worker, state)
      due.add(worker.name)
      return null
    }
    const recent = new Set(Array.isArray(previous?.recent) ? previous.recent : [])
    let recheck = false
    for (const event of page.events) {
      if (!triggersBrief(event)) continue
      const key = createHash('sha256').update(event.event_id).digest('hex')
      if (recent.has(key)) continue
      recent.add(key)
      recheck = true
    }
    // A restart schedules a fresh check. While running, failed reads keep the worker due.
    if (recheck) due.add(worker.name)
    if (cursor !== page.cursor || recheck) {
      state.feed = { scope, cursor: page.cursor, recent: [...recent].slice(-256) }
      save(worker, state)
    }
    return page
  }

  // Both brief and next-ready can hide a task from another caller. While a worker is
  // resting, check only the task of its last attempt. Offers have no versioned task key.
  async function recheckWait(worker, state) {
    due.delete(worker.name)
    const [reason, id, revision, extra] = String(state.wait_key).split(' ')
    const version = Number(revision)
    if (!['ready','open'].includes(reason) || !validId(id) || extra !== undefined ||
        !Number.isSafeInteger(version) || version < 1 || state.wait_scope !== hintScope(config, worker) ||
        id !== state.last_exit?.task || state.last_exit.code !== 0 || !validId(state.owner)) return null
    const task = await guard(worker, state, () => request(config, worker, 'tasks/' + id, isTask)
      .catch(error => {
        // A hidden task proves neither completion nor loss of access to the event reader.
        if (error instanceof Failure && error.details.http_status === 404) return null
        throw error
      }), 'taskFailures')
    if (!task || task.project_id !== worker.project_id || task.task_id !== id || task.version <= version) return null
    if (task.state === 'active' && (!task.active_fence || !(Date.parse(task.lease_expires_at) > Date.now()))) return null
    if (task.state !== 'active' && (task.active_fence !== null || task.lease_expires_at !== null)) return null
    // A newer projection retires the old key for selection only. It cannot authorize
    // a command, prove completion or reset the delay if selection fails.
    return task
  }

  // Looks closely at one worker. Its brief also tells who it is and where the changes begin.
  async function lookClosely(project, worker, state) {
    const changed = waits(state) ? await recheckWait(worker, state) : null
    if ((waits(state) && !changed) || stopping || !mayAsk(worker) || !mayStart(worker, state)) return null
    const brief = await guard(worker, state, () => askBrief(config, worker))
    if (!brief) return null
    due.delete(worker.name)
    if (changed && (brief.actor_id !== state.owner ||
        (brief.primary?.task_id === changed.task_id && (brief.primary.version !== changed.version ||
          brief.primary.state !== changed.state || brief.primary.active_fence !== changed.active_fence)) ||
        (changed.state === 'active' && (brief.primary?.task_id !== changed.task_id ||
          Date.parse(changed.lease_expires_at) <= Date.now())))) return null
    actors.set(worker.name, brief.actor_id)
    if (state.observed_actor !== brief.actor_id) { state.observed_actor = brief.actor_id; save(worker, state) }
    if (!seen[project]) { seen[project] = { reader: worker.name, scope: hintScope(config,worker), cursor: brief.cursor }; projects.get(project).moved = true }
    const found = fromBrief(brief, worker)
    // Empty, ambiguous and same-key replies never cancel a prior wait. A distinct eligible
    // candidate may proceed, but keep the wait intact until its final authority check passes.
    if (waits(state) && (!found?.reason || found.key === state.wait_key)) { state.rested = false; return null }
    if (!found?.reason) { state.rested = false; say(worker, state, found?.kind ?? null, found?.why ?? null); return null }
    return found
  }
  // A committed local intent consumes the slot even if IPC fails before delivery.
  // The host owns the authoritative cross-process lease and all private receipts.
  function dispatch(worker, state, found, identity) {
    const now = Date.now()
    const scope = { run_id: randomUUID().replaceAll('-', ''), worker: worker.name, provider: worker.provider,
      workspace_id: worker.workspace_id, project_id: worker.project_id, consumer_id: worker.consumer_id,
      actor_id: identity.actor_id, session_id: identity.session_id, task_id: found.task,
      invitation_id: found.invitation, origin: config.url.origin, at: now, enrollment: enrollmentKey(identity) }
    const pending = { scope, reads: 0, stage: 'intent' }
    if (!validDispatch(pending)) return say(worker, state, 'authority', 'invalid host selection')
    saveJson(dir, 'starts.json', [...loadStarts().filter(s => s.at > now - DAY),
      { at: now, worker: worker.name, workspace_id: worker.workspace_id, actor: scope.actor_id }])
    Object.assign(state, { dispatch: pending, owner: scope.actor_id, workspace_id: worker.workspace_id,
      provider: worker.provider, kind: 'unknown', why: 'host dispatch awaiting reconciliation' })
    save(worker, state)
    note({ event: 'dispatch_intent', run_id: scope.run_id, worker: worker.name, task: found.task })
    if (stopping || isPaused(worker.name) || unavailable(worker.provider) || Date.parse(identity.expires_at) <= Date.now() ||
        text !== readOwn('wake.json')) return
    // No issue retry. A lost reply can only be reconciled by the protected host.
    hostRequest('issue', scope).then(reply => {
      // The service lock may already belong to a replacement while IPC drains.
      if (stopping || reply?.status !== 'turn-observed' || state.dispatch !== pending || pending.stage !== 'intent') return
      pending.stage = 'turn-observed'
      save(worker, state)
    }).catch(() => {}) // The persistent intent remains the hold.
  }
  const reading = new Set()
  function reconcile(worker, state) {
    const pending = state.dispatch, scope = pending.scope
    if (!process.connected || reading.has(worker.name) || pending.stage === 'confirmed' || waits(state) ||
        !worker.enabled || !worker.dispatch || isPaused(worker.name) || scope.worker !== worker.name ||
        scope.provider !== worker.provider || scope.origin !== config.url.origin ||
        scope.workspace_id !== worker.workspace_id || scope.project_id !== worker.project_id ||
        scope.consumer_id !== worker.consumer_id) return
    pending.reads++
    wait(state, backoff(pending.reads), null, 'unknown', 'host dispatch awaiting reconciliation')
    save(worker, state)
    reading.add(worker.name)
    hostRequest('project', scope).then(reply => {
      if (stopping || state.dispatch !== pending || isPaused(worker.name) || text !== readOwn('wake.json') ||
          !verifiedWork(reply, scope)) return
      // Historical only. Never release the slot, infer availability or reset failures.
      pending.stage = 'confirmed'
      pending.first_work_at = reply.first_work_at
      pending.confirmation_event_id = reply.confirmation_event_id
      save(worker, state)
      note({event: 'first_work_confirmed', run_id: scope.run_id, worker: worker.name,
        task: scope.task_id, evidence_at: pending.first_work_at, event_id: pending.confirmation_event_id})
    }).catch(() => {}).finally(() => reading.delete(worker.name))
  }
  const begin = (worker, state, found) => oneByOne(async () => {
    // Something may have changed since the look, also through the starts before this one.
    if (stopping || state.run || !mayStart(worker, state)) return
    const actor = actors.get(worker.name)
    if (!actor) { due.add(worker.name); return }
    if (text !== readOwn('wake.json')) return
    if (worker.dispatch && (!process.connected || found.reason !== 'acked'))
      return say(worker, state, 'authority', 'requires a connected host and an acknowledged invitation')
    let current
    if (worker.event_hints || worker.dispatch) {
      current = await guard(worker, state, () => request(config, worker, 'identity', isWorkerIdentity), 'identityFailures')
      if (!current) return
      if (current.actor_id !== actor || current.workspace_id !== worker.workspace_id ||
          current.project_id !== worker.project_id || current.consumer_id !== worker.consumer_id ||
          Date.parse(current.expires_at) <= Date.now()) {
        return say(worker, state, 'authority', 'worker identity does not match the current project')
      }
      if (stopping || state.run || !mayStart(worker, state)) return
    }
    if (found.lease_until && found.lease_until <= Date.now()) return
    const reason = conflict(worker, actor, found)
    if (reason) return say(worker, state, 'authority', reason)
    if (worker.dispatch) return dispatch(worker, state, found, current)
    // A program that ended by itself with its work open waits for something. Its own plan counts, but not for hours.
    if (found.reason === 'open' && state.rested && state.last_exit?.task === found.task) {
      state.rested = false
      const ms = Math.min(found.check_at - Date.now(), config.idle_seconds * 1000)
      if (ms > 0) { wait(state, ms, found.key, 'rests', `rests with ${found.task} open`); save(worker, state); return }
    }
    state.rested = false
    const started = await launch(config, worker, state, found, actor, text).catch(error => { if (error instanceof NoAnswer) return false; throw error })
    if (!started) { wait(state, backoff(++state.failures), null, 'failed', 'its program could not be started'); save(worker, state) }
  })

  async function attend(project, members) {
    if (!projects.has(project)) projects.set(project, { next: 0, nextWait: 0, nextHint: 0, asked_at: -Infinity, moved: false })
    const view = projects.get(project), idle = () => members.filter(({ worker, state }) => !state.run && mayStart(worker, state))
    // Nothing runs and nothing may start, so there is nothing to ask. Afterwards everybody is looked at.
    if (!members.some(({ state }) => state.run) && !idle().length) { delete seen[project]; return }
    const news = await follow(project, members)
    // A denied or unreachable reader must not strand local group cleanup or skip a cooldown.
    for (const { worker, state } of members) if (state.run?.ended) {
      if (!news) state.run.gap = true
      const denial = state.kind === 'refused' ? state.why : null
      settle(worker, state)
      if (denial) say(worker, state, 'refused', denial)
    }
    // Cursor loss is uncertainty, not a reason to select on behalf of a running
    // worker or to poll every waiting worker on each pass without a cursor.
    if (!news) for (const { worker, state } of members) if (!state.run && !waits(state)) due.add(worker.name)
    const free = []
    for (const member of idle()) {
      const {worker,state} = member
      if (!mayAsk(worker)) continue
      if (worker.event_hints && !await hints(worker, state)) continue
      free.push(member)
    }
    const close = new Set()
    // A previous conflict can clear for a different task. When an outcome is
    // unknown, refresh the actor in the same brief instead of using a cached
    // actor with a next-ready result.
    const uncertain = news?.any && [...states.values()].some(other => other !== DAMAGED &&
      (other.unreconciled_exit || !other.workspace_id || other.workspace_id === members[0].worker.workspace_id) &&
      (unresolved(other) || other.run && (other.kind === 'unknown' || other.run.orphan_at || other.run.ended?.code === null)))
    for (const { worker, state } of free) {
      if (news?.addressed || uncertain || news?.any && (worker.event_hints || waits(state) || state.kind === 'authority')) due.add(worker.name)
    }
    // Independent rotations. Coalesce waiting hints into one passive read per pass,
    // retaining every other due worker for its turn even if the feed is always busy.
    const periodic = performance.now() - view.asked_at >= config.brief_seconds * 1000
    if (free.length && periodic) view.asked_at = performance.now()
    for (const key of periodic ? ['next','nextWait'] : ['nextHint']) {
      for (let offset = 0; offset < members.length; offset++) {
        const index = (view[key] + offset) % members.length, one = members[index]
        if (!free.includes(one) || waits(one.state) !== (key !== 'next')) continue
        if (!periodic && !due.has(one.worker.name)) continue
        view[key] = index + 1
        close.add(one)
        break
      }
    }
    for (const one of free) if (!waits(one.state) && due.has(one.worker.name)) close.add(one)
    for (const { worker, state } of close) if (mayAsk(worker)) {
      const found = await lookClosely(project, worker, state)
      if (found) await begin(worker, state, found)
    }
    // Opted-in workers already rechecked the current brief. Never take a second path around a refusal.
    if (news?.any) for (const { worker, state } of free.filter(member => !close.has(member))) if (!worker.dispatch && !worker.event_hints && state.kind !== 'authority' && !state.run && !waits(state) && mayAsk(worker) && mayStart(worker, state)) {
      const found = await guard(worker, state, () => fromQueue(config, worker))
      if (!found) continue
      await begin(worker, state, found)
    }
  }
  async function step() {
    let currentConfig = true
    try {
      const now = readOwn('wake.json')
      if (now !== text) { config = parseConfig(now); text = now; refused.clear(); readers.clear(); actors.clear(); for (const { name } of config.workers) due.add(name); note({ event: 'configuration' }) }
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      // Keep supervising prior runs, but never start work from stale settings.
      currentConfig = false
    }
    const starts = loadStarts(), now = Date.now()
    if (starts !== DAMAGED && starts.some(s => s.at > now + 1000)) saveJson(dir, 'starts.json', starts.map(s => ({ ...s, at: Math.min(s.at, now) })))
    const groups = new Map()
    for (const worker of config.workers) {
      if (!states.has(worker.name)) { states.set(worker.name, loadWorker(worker.name)); due.add(worker.name) }
      const state = states.get(worker.name)
      if (!currentConfig || state === DAMAGED || !worker.enabled && !state.run) continue
      if (state.dispatch) { reconcile(worker, state); continue }
      groups.set(projectOf(worker), [...groups.get(projectOf(worker)) ?? [], { worker, state }])
    }
    const all = busyWith(run => !run.ended) ? await processes().catch(error => { if (error instanceof NoAnswer) return null; throw error }) : null
    for (const [name, state] of states) {
      if (state === DAMAGED || !state.run) continue
      const worker = config.workers.find(w => w.name === name)
      if (!state.run.gap && (!worker || state.run.scope !== hintScope(config,worker))) {
        state.run.gap = true
        save({name},state)
      }
      watch(worker ?? { name, ...workerAmounts }, state, all)
      // No request using a removed credential. Account the exit and cooldown locally.
      if (!worker && state.run.ended) {
        state.run.gap = true
        settle({ name }, state)
      }
    }
    await Promise.all([...groups].map(([project, members]) => attend(project, members)))
    if ([...projects.values()].some(view => view.moved)) { saveJson(dir, 'positions.json', seen); for (const view of projects.values()) view.moved = false }
  }
  if (loadStarts() !== DAMAGED && !existsSync(at('starts.json'))) saveJson(dir, 'starts.json', [])
  note({ event: 'service started' })
  process.stderr.write('wake: running\n')
  while (!stopping) {
    let pause = config.look_seconds * 1000
    // A full disk, for example. What is not noted does not start, so the service can try again later.
    try { await step() } catch (error) { process.stderr.write(`wake: unexpected problem: ${error.code ?? error.message}\n`); pause = Math.max(pause, 10_000) }
    if (!stopping) await new Promise(done => { const timer = setTimeout(done, pause); wake = () => { clearTimeout(timer); done() } })
  }
  // The programs go on. The next service knows them by their notes.
  note({ event: 'service stopped' })
}

// The public API lacks a protected receipt binding session, attempt, fence and source.
// Never promote a process, event, cursor gap or previous journal field to admission or work.
async function status(config) {
  let holder = null
  try { holder = JSON.parse(readFileSync(at('lock'), 'utf8')) } catch {}
  const time = ms => ms ? new Date(ms).toISOString() : null
  const service = await runs(holder).catch(() => null), all = await processes().catch(() => null), starts = loadStarts()
  const removed = readdirSync(dir).flatMap(file => {
    const name = /^worker-(.+)\.json$/.exec(file)?.[1]
    if (!name || !nameRule.test(name) || config.workers.some(w => w.name === name)) return []
    const state = loadWorker(name)
    return state.run || unresolved(state) ? [{ name, ...workerAmounts, provider: state.run?.provider ?? state.provider ?? name, removed: true }] : []
  })
  const sampled = Date.now()
  const workers = [...config.workers, ...removed].map(worker => {
    const state = loadWorker(worker.name), limit = overLimit(config, worker, starts, state.observed_actor ?? state.owner), provider = loadProvider(worker.provider)
    const live = state.run && all ? ownership(state.run, all) : null
    const processState = !state.run ? 'none' : state.run.ended ? 'ended' : !live ? 'unknown' : live.length ? 'running' : 'ended'
    const hint = state.run?.observation
    const age = Number.isFinite(hint?.at) && sampled >= hint.at ? sampled - hint.at : null
    const budget = Math.min(config.idle_seconds, 300) * 1000
    const runAge = state.run && sampled >= state.run.at ? sampled - state.run.at : null
    const stale = !!hint && (age === null || age >= budget)
    const overdue = !!state.run && (runAge === null || runAge >= budget)
    const is = (name, reason, next_at = null) => ({ name: worker.name, provider: worker.provider, state: name, reason, next_at: time(next_at), task: state.run?.task ?? null,
      started_at: time(state.run?.at), run_id: state.run?.id ?? null, sampled_at: time(sampled),
      process_state: processState, admission: 'unknown', progress: 'unknown', evidence_at: null, last_checkpoint_at: null,
      run_age_ms: runAge, progress_overdue: overdue, last_checkpoint_age_ms: null,
      removed: !!worker.removed, gap: state.run?.gap ?? null, observation: hint ?? null,
      observation_age_ms: age, observation_stale: stale,
      last_exit: state.last_exit ? { ...state.last_exit, evidence_at: null } : null })
    if (state === DAMAGED) return is('blocked', `worker-${worker.name}.json is damaged, so it does not start`)
    if (state.dispatch) {
      const {scope,stage,first_work_at,confirmation_event_id} = state.dispatch
      return { ...is('unknown', 'host dispatch requires independent settlement'),
        task: scope.task_id, run_id: scope.run_id, dispatch_history: { stage, first_work_at: time(first_work_at),
          confirmation_event_id: confirmation_event_id ?? null }, process_state: 'unknown' }
    }
    if (unresolved(state) || state.run?.ended?.code === null) return is('unknown', missingResult)
    if (worker.event_hints && state.reader_refused === hintScope(config, worker))
      return is('blocked', 'the optional event reader or its scope is unavailable, check configuration')
    if (state.run) {
      if (!all) return is('unknown', 'the computer does not tell whether its program runs')
      if (!live) return is('unknown', 'cannot verify the groups of this run')
      if (state.run.ended || !live.length) return is('offline', state.why ?? 'its program has ended, the result is not read yet')
      if (state.run.orphan_at || state.run.too_long) return is('unknown', 'waiting for the remaining processes to end')
      if (state.run.lease_until && sampled >= state.run.lease_until) return is('unknown', 'the last observed lease expired')
      if (state.run.gap || stale) return is('unknown', state.run.gap ? 'project history is incomplete' : 'the last activity hint is stale')
      if (overdue) return is('unknown', 'no verified progress within the monitoring interval')
      return is('started', state.why ?? 'program running, admission and work unverified')
    }
    if (!worker.enabled) return is('disabled', 'is not enabled')
    if (isPaused(worker.name)) return is('paused', 'is paused')
    if (state.kind === 'authority' && limit) return is('blocked', limit.why, limit.next_at)
    if (['refused', 'authority'].includes(state.kind)) return is('blocked', state.why)
    if (state.kind === 'core') return is('unknown', state.why)
    if (provider === DAMAGED) return is('blocked', `provider-${worker.provider}.json is damaged`)
    if (provider.failures) return is('unknown', `${worker.provider} reported unavailable, quota unverified, awaiting verified recovery`)
    if (limit) return is('blocked', limit.why, limit.next_at)
    if (waits(state)) return is(state.kind === 'rests' ? 'offline' : 'queued', state.why, state.wait_until)
    return is('idle', 'has nothing to do')
  })
  return { service: service === null ? 'unknown' : service ? 'running' : 'stopped', paused: existsSync(at('pause')), workers }
}
const asText = ({ service, paused, workers }) => [`service: ${service}${paused ? ', everything is paused' : ''}`,
  ...workers.map(w => `${w.name}  ${w.state}  ${w.reason}${w.task ? ', ' + w.task : ''}${w.next_at ? ', next attempt ' + w.next_at : ''}`)].join('\n')

try {
  let values, positionals
  try { ({ values, positionals } = parseArgs({ options: { dir: { type: 'string' }, worker: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: true })) } catch { refuse(USAGE) }
  const [action] = positionals
  dir = values.dir
  if (positionals.length !== 1 || !['run', 'status', 'pause', 'resume'].includes(action) || values.worker !== undefined && !['pause', 'resume'].includes(action) || values.json && action !== 'status') refuse(USAGE)
  try { checkRuntime(process.env) } catch (error) { refuse(error.message) }
  const config = open()
  if (action === 'status') { const now = await status(config); process.stdout.write((values.json ? JSON.stringify(now, null, 1) : asText(now)) + '\n') }
  else if (action === 'run') await locked(dir, () => refuse('a service already runs for this directory'), () => serve())
  else {
    if (values.worker !== undefined && !config.workers.some(worker => worker.name === values.worker)) refuse('there is no worker with this name')
    const file = values.worker === undefined ? 'pause' : `pause-worker-${values.worker}`
    if (action === 'pause') writeFileSync(at(file), '', { mode: 0o600 })
    else rmSync(at(file), { force: true })
  }
  process.exitCode = 0
} catch (error) {
  process.stderr.write(`wake: ${error instanceof Refused ? error.message : 'unexpected problem: ' + (error.code ?? error.message)}\n`)
  process.exitCode = error instanceof Refused ? 64 : 70
}
