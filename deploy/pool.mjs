// A shared queue for heavy commands on one computer. A command reserves memory and processors and runs only when there
// is room for it. The reservations are files in one private directory, so there is no service, database or network.
// Only programs that the queue started itself are ever stopped.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { availableParallelism, constants, hostname, totalmem } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { NoAnswer, exists, hex, identity, locked, processes, same, saveJson } from './process.mjs'

process.umask(0o077)
const USAGE = `usage: agent-commons pool run --dir /absolute/path --name NAME [--memory MIB] [--cpus N] [--heavy] [--wait SECONDS] [--retry] -- command [arguments]
       agent-commons pool status --dir /absolute/path`
// No room in time, not enough memory on the computer, more memory than reserved, failed while memory ran out somewhere.
const NO_ROOM = 69, OUT_OF_MEMORY = 75, OVER_RESERVATION = 76, UNCLEAR = 77
class Refused extends Error {}
const refuse = reason => { throw new Refused(reason) }
class Busy extends Error {}
const busy = () => { throw new Busy() }

const dashes = process.argv.indexOf('--')
const command = dashes < 0 ? [] : process.argv.slice(dashes + 1)
let dir
const at = name => join(dir, name)
function readJson(name) { try { return JSON.parse(readFileSync(at(name), 'utf8')) } catch { return null } }

function open(create) {
  if (!dir || !isAbsolute(dir)) refuse('--dir needs the absolute path of the shared directory')
  if (create && !existsSync(dir)) try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') refuse('the parent directory must exist') }
  if (!existsSync(dir)) refuse('no queue here')
  const st = lstatSync(dir)
  if (!st.isDirectory() || realpathSync(dir) !== dir || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700) refuse('a private 0700 directory of this user is required, without links in its path')
  if (!existsSync(at('capacity.json'))) {
    if (!create) refuse('no queue here')
    if (readdirSync(dir).some(name => !/^(lock|capacity\.json)(\.[0-9a-f]{8})?$/.test(name))) refuse('this directory holds other files')
    // A quarter stays free for everything outside the queue.
    saveJson(dir, 'capacity.json', { host: hostname(), memory_mib: Math.floor(totalmem() / 2 ** 20 * .75), cpus: availableParallelism(), patience_seconds: 60 })
  }
  const capacity = readJson('capacity.json')
  if (!['memory_mib', 'cpus', 'patience_seconds'].every(key => Number.isInteger(capacity?.[key]) && capacity[key] > 0)) refuse('damaged capacity.json')
  if (capacity.host !== hostname()) refuse(`this queue belongs to another computer, ${capacity.host}. Each one needs its own`)
  return capacity
}

// ---- What runs and what it uses
// A group lives as long as one of its processes, even if the first one has ended. Its number is not used again before.
function groupRuns(entry, all) {
  if (!entry.group || !all.some(p => p.group === entry.group && !p.ended)) return false
  const first = all.find(p => p.pid === entry.group)
  return !first || same(first, entry.group_identity ?? {})
}
function used(group, all) {
  let mib = 0
  for (const p of all) if (p.group === group) {
    // Memory that several processes share counts once here. Linux only.
    try { mib += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p.pid}/smaps_rollup`, 'utf8'))[1]) / 1024 } catch { mib += p.mib }
  }
  return mib
}
// What the computer itself says is free. Other systems do not report it in a comparable way.
function available() { try { return Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) / 1024 } catch { return Infinity } }
// How often Linux has ended a process here for lack of memory. AC_POOL_OOM_EVENTS names the memory.events of a container.
function shortages() {
  const count = file => { try { return Number(/^oom_kill\s+(\d+)/m.exec(readFileSync(file, 'utf8'))?.[1] ?? 0) } catch { return 0 } }
  return ['/proc/vmstat', process.env.AC_POOL_OOM_EVENTS].filter(Boolean).map(count).join()
}

// ---- The line
// A changed note says nothing about the room its command takes, so nobody else starts beside it.
const sound = entry => ['memory', 'cpus', 'place', 'since'].every(key => Number.isInteger(entry[key]) && entry[key] > 0)
// With all processes the answer is certain. Without, a number that is used again still counts, which costs nothing to ask.
function entries(all) {
  const list = []
  for (const name of readdirSync(dir).filter(name => /^run-[0-9a-f]{8}\.json$/.test(name))) {
    const entry = readJson(name)
    const lives = entry && (Number.isInteger(entry.pid) && entry.pid > 0 && exists(entry.pid) && (!all || all.some(p => p.pid === entry.pid && same(p, entry))) ||
      Number.isInteger(entry.group) && entry.group > 1 && exists(-entry.group) && (!all || groupRuns(entry, all)))
    if (lives) list.push({ ...entry, ...!sound(entry) && { memory: Infinity, cpus: Infinity, place: 0, since: 0, running: true }, file: name })
    else if (action === 'run') rmSync(at(name), { force: true })
  }
  return list.sort((a, b) => a.place - b.place || (a.file < b.file ? -1 : 1))
}
const sum = (list, key) => list.reduce((total, entry) => total + entry[key], 0)
const fits = (entry, others, capacity, memory) => sum(others, 'memory') + entry.memory <= memory && sum(others, 'cpus') + entry.cpus <= capacity.cpus &&
  !(entry.heavy && others.some(other => other.heavy))
// memory: what the queue may use now, which can be less than its limit because of other programs.
function mayStart(mine, list, capacity, memory) {
  const running = list.filter(entry => entry.running), fit = (entry, others) => fits(entry, others, capacity, memory)
  if (!fit(mine, running)) return false
  for (const earlier of list) {
    if (earlier.file === mine.file) return true
    // One that could not even start alone, because of other programs, keeps nobody back.
    if (earlier.running || !fit(earlier, [])) continue
    if (fit(earlier, running)) return false
    // One that has waited too long lets pass only what leaves its room untouched. The heavy one before it will end.
    if (Date.now() - earlier.since >= capacity.patience_seconds * 1000 &&
      !fit(earlier, [...running.filter(entry => !(earlier.heavy && entry.heavy)), { ...mine, heavy: mine.heavy && earlier.heavy }])) return false
  }
  return false
}
// Memory that runs in the queue is free for it again later, so it counts as free here and as reserved above.
const queueMemory = (list, all, capacity) => Math.min(capacity.memory_mib, available() + sum(list.filter(entry => entry.running && Number.isInteger(entry.group)).map(entry => ({ mib: used(entry.group, all) })), 'mib'))
async function underLock(work) {
  for (;;) {
    try { return await locked(dir, busy, work) } catch (error) { if (!(error instanceof Busy)) throw error }
    await sleep(50 + Math.random() * 200)
  }
}

// ---- One command
let stopping = null, group = null
const signalGroup = signal => { if (group) try { process.kill(-group, signal) } catch {} }
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopping ??= signal; signalGroup(signal) })

const LOOK_MS = 500
// Without the lock. Most looks end after the notes. Every tenth one asks for certain, in case a number is used again.
async function mightStart(me, capacity, look) {
  try {
    const list = entries(look % 10 === 9 ? await processes() : null)
    if (!fits(me, list.filter(entry => entry.running), capacity, capacity.memory_mib)) return false
    return mayStart(me, list, capacity, available() === Infinity ? capacity.memory_mib : queueMemory(list, await processes(), capacity))
  } catch (error) { if (error instanceof NoAnswer) return false; throw error }
}
// Waits for room, and starts the command in the same moment under the lock. A look takes no lock and
// on Linux starts no program, so that many waiting commands leave the processors to those that run.
async function enter(mine, deadline) {
  const file = `run-${hex()}.json`, me = { ...mine, ...await identity(process.pid), file, since: Date.now(), running: false, group: null, group_identity: null }
  me.place = Math.max(0, ...entries().map(entry => entry.place)) + 1
  saveJson(dir, file, me)
  try {
    for (let told = false, look = 0, capacity; !stopping; look++) {
      // Somebody may be writing the file at this moment. Until it can be read again, the last limits count.
      if (!capacity || readJson('capacity.json')) capacity = open(true)
      checkSize(mine, capacity)
      const began = performance.now()
      const child = !await mightStart(me, capacity, look) ? null : await underLock(async () => {
        const all = await processes(), list = entries(all)
        return stopping || !mayStart(me, list, capacity, queueMemory(list, all, capacity)) ? null : launch(me, file)
      }).catch(error => { if (error instanceof NoAnswer) return null; throw error })
      if (child) return { child, file, waited: Date.now() - me.since }
      if (Date.now() >= deadline) break
      if (!told) { told = true; process.stderr.write(`pool: ${me.name} waits for room\n`) }
      // Looking may take 2 % of one processor at most, for example while other programs use the memory.
      await sleep(Math.max(50, Math.min(Math.max(LOOK_MS, 50 * (performance.now() - began)) * (.8 + Math.random() * .4), deadline - Date.now())))
    }
  } catch (error) { rmSync(at(file), { force: true }); throw error }
  rmSync(at(file), { force: true })
  return null
}
async function launch(me, file) {
  // The shell waits until its number is noted. If this command dies before that, the program never starts.
  const child = spawn('sh', ['-c', 'read -r go <&3 && [ "$go" = go ] || exit 1; exec 3<&-; exec "$@"', 'pool', ...command],
    { env: { ...process.env, AC_POOL_MEMORY_MIB: String(me.memory), AC_POOL_CPUS: String(me.cpus), AC_POOL_INSIDE: at(file) }, stdio: ['ignore', 'inherit', 'inherit', 'pipe'], detached: true })
  child.ended = new Promise(done => { child.once('error', () => done({ code: 127, signal: null })); child.once('exit', (code, signal) => done({ code, signal })) })
  child.stdio[3].on('error', () => {})
  try {
    if (child.pid) {
      const group = child.pid, group_identity = await identity(group)
      if (!group_identity) throw new NoAnswer('no identity for the queue child')
      const owner = process.env.AC_WAKE_GROUPS
      if (owner !== undefined) {
        const id = /^groups-([a-f0-9]{32})$/.exec(basename(owner))?.[1]
        if (!id || !isAbsolute(owner) || realpathSync(owner) !== owner) refuse('invalid wake group directory')
        // The child's go pipe is still closed to writes. Wake must know this group even if pool dies next.
        saveJson(owner, 'group-' + group + '.json', { id, group, group_identity })
      }
      saveJson(dir, file, { ...me, running: true, group, group_identity })
    }
  } catch (error) { child.stdio[3].destroy(); throw error } // It ends without starting anything.
  return child
}
// A command of this queue that calls the queue again already has its room. A second place would wait for its own end.
async function inside() {
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit' })
  const forward = signal => child.kill(signal)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, forward)
  return new Promise(done => { child.once('error', () => done(127)); child.once('exit', (code, signal) => done(signal ? 128 + constants.signals[signal] : code)) })
}
async function attempt(mine, deadline, number) {
  const place = await enter(mine, deadline)
  if (!place) return null
  const { child, file, waited } = place, atStart = shortages(), begin = Date.now()
  group = child.pid
  let lastLook = atStart, peak = null, over = false, ended = null
  if (stopping) signalGroup(stopping)
  child.stdio[3].end('go\n')
  child.ended.then(result => { ended = result })
  while (!ended) {
    await Promise.race([sleep(500), child.ended])
    if (ended) break
    lastLook = shortages()
    const all = await processes().catch(() => null)
    if (!all) continue
    const now = used(group, all)
    peak = Math.max(peak ?? 0, now)
    if (now > mine.memory && !over) { over = true; signalGroup('SIGKILL') }
  }
  // Whatever the command left running belongs to it, and its room is free only without it.
  // The first process has ended, so if its number exists again, it belongs to somebody else.
  for (let i = 0; ; i++) {
    if (!exists(-group)) break
    const all = await processes().catch(() => null)
    if (all && (!all.some(p => p.group === group && !p.ended) || all.some(p => p.pid === group && !p.ended))) break
    signalGroup(i < 50 ? 'SIGTERM' : 'SIGKILL')
    await sleep(100)
  }
  group = null
  rmSync(at(file), { force: true })
  const { code, signal } = ended, now = shortages()
  const killed = signal === 'SIGKILL' || code === 137
  const outcome = stopping ? 'stopped' : over ? 'over-reservation' : code === 0 ? 'done' : killed && now !== lastLook ? 'out-of-memory' : now !== atStart ? 'unclear' : killed ? 'killed' : 'failed'
  const result = { at: new Date().toISOString(), name: mine.name, attempt: number, outcome, code, signal, memory_mib: mine.memory, peak_mib: peak && Math.round(peak), waited_seconds: Math.round(waited / 1000), seconds: Math.round((Date.now() - begin) / 1000) }
  appendFileSync(at('log.jsonl'), JSON.stringify(result) + '\n', { mode: 0o600, flush: true })
  return result
}
const REASONS = {
  'over-reservation': 'was stopped because it took more memory than it reserved',
  'out-of-memory': 'was ended by the system for lack of memory. This says nothing about the command itself',
  killed: 'was killed, and nothing shows a lack of memory',
  unclear: 'failed while the system ended a process for lack of memory. It may or may not be the reason'
}
const checkSize = (mine, capacity) => { if (mine.memory > capacity.memory_mib || mine.cpus > capacity.cpus) refuse(`this queue has ${capacity.memory_mib} MiB and ${capacity.cpus} processors in all`) }
async function run(options) {
  const whole = (text, fallback) => text === undefined ? fallback : /^[1-9]\d{0,8}$/.test(text) ? Number(text) : refuse(USAGE)
  if (!command.length || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.name ?? '')) refuse(USAGE)
  const mine = { name: options.name, memory: whole(options.memory, 512), cpus: whole(options.cpus, 1), heavy: options.heavy ?? false }
  const outer = process.env.AC_POOL_INSIDE
  const deadline = Date.now() + whole(options.wait, 86400) * 1000
  checkSize(mine, open(true))
  const room = outer && dirname(outer) === dir ? readJson(basename(outer)) : null
  if (room?.running) {
    if (mine.heavy && !room.heavy) refuse(`${mine.name} is heavy, so ${room.name}, which it runs in, needs --heavy too`)
    return inside()
  }
  for (let number = 1; ; number++) {
    const result = await attempt(mine, deadline, number)
    if (stopping) return 128 + constants.signals[stopping]
    if (!result) { process.stderr.write(`pool: no room for ${mine.name} in time, it did not run\n`); return NO_ROOM }
    if (REASONS[result.outcome]) process.stderr.write(`pool: ${mine.name} ${REASONS[result.outcome]} (reserved ${mine.memory} MiB${result.peak_mib ? `, seen ${result.peak_mib} MiB` : ''})\n`)
    if (result.outcome === 'out-of-memory') { if (options.retry && number === 1) continue; return OUT_OF_MEMORY }
    if (result.outcome === 'over-reservation') return OVER_RESERVATION
    if (result.outcome === 'unclear') return UNCLEAR
    return result.signal ? 128 + constants.signals[result.signal] : result.code
  }
}
async function status() {
  const capacity = open(false), all = entries(await processes()), running = all.filter(entry => entry.running)
  return [`${sum(running, 'memory')} of ${capacity.memory_mib} MiB and ${sum(running, 'cpus')} of ${capacity.cpus} processors reserved`,
    ...all.map(entry => `${entry.running ? 'running' : 'waiting'}  ${entry.name}  ${entry.memory} MiB  ${entry.cpus} cpu${entry.heavy ? '  heavy' : ''}  since ${new Date(entry.since).toISOString()}`)].join('\n')
}

let action
try {
  let values, positionals
  const options = { dir: { type: 'string' }, name: { type: 'string' }, memory: { type: 'string' }, cpus: { type: 'string' }, heavy: { type: 'boolean' }, wait: { type: 'string' }, retry: { type: 'boolean' } }
  try { ({ values, positionals } = parseArgs({ args: process.argv.slice(2, dashes < 0 ? undefined : dashes), options, allowPositionals: true })) } catch { refuse(USAGE) }
  ;[action] = positionals
  dir = values.dir
  if (positionals.length !== 1 || !['run', 'status'].includes(action)) refuse(USAGE)
  if (action === 'run') process.exitCode = await run(values)
  else process.stdout.write(await status() + '\n')
} catch (error) {
  process.stderr.write(`pool: ${error instanceof Refused ? error.message : 'unexpected problem: ' + (error.code ?? error.message)}\n`)
  process.exitCode = error instanceof Refused ? 64 : 70
}
