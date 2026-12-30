// Which process is meant, and one command at a time in a directory. Used by local.mjs and pool.mjs.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const hex = () => randomBytes(4).toString('hex')
// Linux tells everything in /proc. That starts no program, so it is cheap and works while memory is short. Other systems need ps,
// and AC_USE_PS=1 uses it on Linux too. No answer says nothing about a process, so nobody may take it for "has ended".
const proc = process.env.AC_USE_PS !== '1' && existsSync('/proc/self/stat')
export class NoAnswer extends Error {}
async function ps(...args) {
  for (let i = 0; i < 3; i++) {
    const { error, stdout, stderr } = await new Promise(done => execFile('ps', args, { env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', maxBuffer: 2 ** 24 }, (error, stdout, stderr) => done({ error, stdout, stderr })))
    // With -p, 1 means that there is no such process.
    if (!error || (error.code === 1 && !stderr && args.includes('-p'))) return stdout
    await sleep(100)
  }
  throw new NoAnswer('the program ps does not answer')
}
const ask = file => { try { return readFileSync(file, 'utf8') } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw new NoAnswer('the system does not answer') } }
// Linux can hide the processes of other users (hidepid=1). One that may not get a signal from here is theirs, and nothing of ours.
const theirs = pid => { try { process.kill(pid, 0); return false } catch (error) { return error.code === 'EPERM' } }
// The name of a program can contain spaces and brackets, so the fields count from the last one.
function stat(pid) {
  let text
  try { text = ask(`/proc/${pid}/stat`) } catch (error) { if (theirs(Number(pid))) return null; throw error }
  const fields = text?.slice(text.lastIndexOf(')') + 2).split(' ')
  return fields?.length > 21 ? { state: fields[0], group: Number(fields[2]), ticks: Number(fields[19]), mib: Number(fields[21]) / 256 } : null
}
const boot = proc ? ask('/proc/sys/kernel/random/boot_id')?.trim() : null
// The same form as lstart of ps. Linux counts 100 ticks a second.
const clock = ticks => { const [day, date, month, year, time] = new Date((Number(/^btime (\d+)/m.exec(ask('/proc/stat'))[1]) + Math.floor(ticks / 100)) * 1000).toUTCString().replace(',', '').split(' '); return `${day} ${month} ${date} ${time} ${year}` }

// A process number can be used again, so its start belongs to it: in UTC, whatever zone the computer is in now, and on Linux also
// counted from the start of the computer, which no change of the clock can move. Null if there is no such process.
export async function identity(pid) {
  if (proc) { const found = stat(pid); return found && { pid, started: clock(found.ticks), boot: `${boot}:${found.ticks}` } }
  const started = (await ps('-o', 'lstart=', '-p', String(pid))).trim()
  return started ? { pid, started } : null
}
export const same = (a, b) => a.boot && b.boot ? a.boot === b.boot : Math.abs(Date.parse(a.started + ' UTC') - Date.parse(b.started + ' UTC')) <= 2000
// False only if it has certainly ended.
export const exists = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
export async function runs(v) {
  if (!Number.isInteger(v?.pid) || v.pid < 1 || !v.started || !exists(v.pid)) return false
  const now = await identity(v.pid)
  return now !== null && same(now, v)
}
/** Every process: its number, its group, whether it has ended without being collected, its memory and its start. */
export async function processes() {
  if (proc) return readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => { const p = stat(name); return p ? [{ pid: Number(name), group: p.group, ended: p.state === 'Z', mib: p.mib, get started() { return clock(p.ticks) }, boot: `${boot}:${p.ticks}` }] : [] })
  return (await ps('-A', '-o', 'pid=,pgid=,stat=,rss=,lstart=')).split('\n').filter(Boolean).map(line => {
    const [pid, group, state, rss, ...started] = line.trim().split(/\s+/)
    return { pid: Number(pid), group: Number(group), ended: state.startsWith('Z'), mib: Number(rss) / 1024, started: started.join(' ') }
  })
}
// Complete under its name or not there at all, also after a power loss.
export function saveJson(directory, name, value) {
  const file = join(directory, `${name}.${hex()}`)
  writeFileSync(file, JSON.stringify(value, null, 1) + '\n', { mode: 0o600, flag: 'wx', flush: true })
  renameSync(file, join(directory, name))
}

// Calls busy, which throws, if another command holds the lock. The lock of a command that no longer runs is taken over.
export async function locked(directory, busy, work) {
  const at = name => join(directory, name), mine = JSON.stringify(await identity(process.pid)), own = at(`lock.${hex()}`)
  const holds = () => { try { return readFileSync(at('lock'), 'utf8') === mine } catch { return false } }
  writeFileSync(own, mine, { mode: 0o600, flag: 'wx', flush: true })
  try {
    for (;;) {
      try { linkSync(own, at('lock')); break } catch (error) { if (error.code !== 'EEXIST') throw error }
      let held
      try { held = readFileSync(at('lock'), 'utf8') } catch { continue }
      // A lock is complete before it gets its name, so only a power loss leaves an unreadable one.
      let holder = null
      try { holder = JSON.parse(held) } catch {}
      if (await runs(holder)) busy()
      const taken = at(`lock.${hex()}`)
      try {
        if (readFileSync(at('lock'), 'utf8') !== held) continue
        renameSync(at('lock'), taken)
      } catch { continue }
      // Someone else was faster and this is their new lock.
      if (readFileSync(taken, 'utf8') !== held) { try { linkSync(taken, at('lock')) } catch {} rmSync(taken); busy() }
      rmSync(taken)
    }
    // Another command may have taken this lock away by mistake in that moment, and a third one may have it now.
    await sleep(100)
    if (!holds()) busy()
  } finally { rmSync(own, { force: true }) }
  try { return await work() } finally { if (holds()) rmSync(at('lock'), { force: true }) }
}
