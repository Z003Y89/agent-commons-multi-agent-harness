// One installation on this computer, with one command for each step. Cluster operations compare the registration
// (installation.json) with the PostgreSQL cluster itself, and refuses if anything is missing or contradicts it.
// An upgrade can be repeated after a crash: what is left to do follows from the database, not from a log.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { integer, migrationPlan, readSecret, requireRuntime } from './config.mjs'

const [action, state] = process.argv.slice(2)
const metadataOnly = action === 'recovery-preview' || action === 'rollback-preview' || action === 'remove-preview'
// process.mjs reads the host boot identity at import time.
const { hex, identity, locked, runs, saveJson } = metadataOnly ? {} : await import('./process.mjs')
const pg = metadataOnly ? null : (await import('pg')).default
if (!metadataOnly) process.umask(0o077)
const ROOT = metadataOnly ? null : realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const base = metadataOnly ? null : { PATH: process.env.PATH, HOME: process.env.HOME ?? '/', LC_ALL: 'C' }
const refuse = reason => { throw new Error(reason) }
const at = name => join(state, name)

const run = (file, args, more = {}) => new Promise(done => execFile(file, args, { env: { ...base, ...more }, encoding: 'utf8', maxBuffer: 2 ** 24 },
  (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout, stderr })))
// The server that pg_ctl starts would hold a pipe of this process open.
const pgCtl = (...args) => new Promise(done => spawn('pg_ctl', ['-D', at('pgdata'), '-w', '-t', '120', ...args], { env: base, stdio: 'ignore' })
  .once('error', () => done(false)).once('exit', code => done(code === 0)))
async function must(what, ...args) {
  const result = await run(...args)
  if (result.code) refuse(`${what} failed: ${result.stderr.trim().split('\n').at(-1) || 'no details'}`)
  return result.stdout
}
async function free(port) {
  const server = createServer()
  try { return await new Promise(done => { server.once('error', () => done(false)); server.listen(port, '127.0.0.1', () => done(server.address().port)) }) } finally { server.close() }
}
function readJson(name) { try { return JSON.parse(readFileSync(at(name), 'utf8')) } catch { return null } }
const save = (name, value) => saveJson(state, name, value)

// ---- Registration and identity
const inspectRecovery = 'preserve state and use local recovery-preview STATE for independent owner review'
const isRelease = path => typeof path === 'string' && isAbsolute(path)
const isPassword = name => /^api-password(-[0-9a-f]{8})?$/.test(name)
const isSaved = v => v === null || (isRelease(v?.release) && /^backup-[0-9a-f]{8}$/.test(v.backup) && /^[0-9a-f]{64}$/.test(v.sha256) && isPassword(v.api_password_file))
const isPort = v => Number.isInteger(v) && v > 1023 && v < 65536
function privateState() {
  if (!state || !isAbsolute(state)) refuse('absolute path of the installation required')
  if (!existsSync(state)) refuse('no registration here')
  const st = lstatSync(state)
  if (!st.isDirectory() || realpathSync(state) !== state || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700) refuse('a private 0700 directory of this user is required, without links in its path')
}
function registration() {
  const file = at('installation.json')
  if (!existsSync(file)) refuse(existsSync(at('installing.json')) ? `the installation was interrupted, do not repeat install before review. ${inspectRecovery}` : 'no registration here')
  const st = lstatSync(file), v = readJson('installation.json')
  return checkedRegistration(st, v)
}
function checkedRegistration(st, v) {
  if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600) refuse('damaged or unknown registration')
  return checkedRegistrationData(v)
}
function checkedRegistrationData(v) {
  if (v?.format !== 1 || !/^[0-9a-f-]{36}$/.test(v.id) || !/^\d+$/.test(v.system) ||
    !isPort(v.db_port) || !isPort(v.api_port) || !isRelease(v.release) || !isPassword(v.api_password_file) || !isSaved(v.pending) || !isSaved(v.previous) ||
    !(v.rolling_back === null || /^pgdata-replaced-[0-9a-f]{8}$/.test(v.rolling_back))) refuse('damaged or unknown registration')
  return v
}
const hasRelease = path => existsSync(join(path, 'deploy/agent-commons')) || refuse('the registered release is missing: ' + path)
const system = async () => /system identifier:\s+(\d+)/.exec(await must('reading the cluster', 'pg_controldata', ['-D', at('pgdata')]))?.[1]
const clusterRuns = async () => (await run('pg_ctl', ['-D', at('pgdata'), 'status'])).code === 0
async function admin(port, work, database = 'agent_commons') {
  const client = new pg.Client({ host: '127.0.0.1', port, user: 'ac_admin', password: readSecret(at('admin-password')), database, connectionTimeoutMillis: 5000 })
  client.on('error', () => {})
  await client.connect()
  try { return await work(client) } finally { await client.end() }
}
const RECOVERY = 'agent_commons_restore_local'
const rename = (v, from, to) => admin(v.db_port, async c => {
  await c.query('SELECT pg_terminate_backend(pid,10000) FROM pg_stat_activity WHERE datname=$1', [from])
  await c.query(`ALTER DATABASE ${from} RENAME TO ${to}`)
}, 'postgres')
async function identify(v, start = false, restoringSession = false) {
  const mismatch = () => refuse('the registration does not match the database cluster, nothing was changed')
  // A crash while a backup was put in place. Only a command that holds the lock may finish it.
  if (action !== 'status' && !existsSync(at('pgdata')) && existsSync(at('pgdata-restored'))) renameSync(at('pgdata-restored'), at('pgdata'))
  if (await system() !== v.system) mismatch()
  if (!await clusterRuns()) {
    if (!start) return false
    if (!await free(v.db_port)) refuse(`database port ${v.db_port} is in use`)
    await startCluster(v)
  }
  if (Number(readFileSync(at('pgdata/postmaster.pid'), 'utf8').split('\n')[3]) !== v.db_port) mismatch()
  const [row] = (await admin(v.db_port, c => c.query(`SELECT system_identifier::text AS system,current_setting('data_directory') AS dir,
    (SELECT string_agg(datname,',') FROM pg_database WHERE datname IN ('agent_commons',$1)) AS names FROM pg_control_system()`, [RECOVERY]), 'postgres')).rows
  if (row.system !== v.system || realpathSync(row.dir) !== at('pgdata')) mismatch()
  // A crash while the coordinator got a new session.
  if (action === 'recover' && !restoringSession && row.names !== 'agent_commons') refuse('unexpected database state, independent owner review required')
  if (action !== 'status' && row.names === RECOVERY) await rename(v, RECOVERY, 'agent_commons')
  return true
}
async function startCluster(v) {
  if (!await pgCtl('-l', at('postgres.log'), '-o', `-c listen_addresses=127.0.0.1 -c port=${v.db_port} -c unix_socket_directories=''`, 'start')) refuse('the database did not start, see postgres.log')
}
async function stopCluster() {
  if (await clusterRuns() && !await pgCtl('-m', 'fast', 'stop')) refuse('the database did not stop, see postgres.log')
}

const busy = () => refuse('another command works on this installation')

// ---- The program
const settings = v => ({ AC_DB_HOST: '127.0.0.1', AC_DB_PORT: String(v.db_port), AC_DB_NAME: 'agent_commons' })
async function program(port) {
  const v = readJson('program.json')
  return await runs(v) && (!port || v.port === port) ? v.pid : null
}
async function answers(port, redirect = 'follow') { return (await fetch(`http://127.0.0.1:${port}/ready`, { redirect, signal: AbortSignal.timeout(5000) }).catch(() => null))?.status === 200 }
async function stopProgram() {
  const pid = await program()
  if (pid) {
    process.kill(pid, 'SIGTERM')
    for (let i = 0; i < 200 && await program(); i++) await sleep(100)
    if (await program()) process.kill(pid, 'SIGKILL')
  }
  rmSync(at('program.json'), { force: true })
}
async function startProgram(v, port = v.api_port) {
  // One that runs already must be this one and answer. Another one, or one that is just ending, is replaced.
  for (let i = 0; i < 50 && await program(port) && readJson('program.json')?.release === v.release; i++) { if (await answers(port)) return; await sleep(200) }
  await stopProgram()
  hasRelease(v.release)
  if (!await free(port)) refuse(`port ${port} is in use`)
  const log = openSync(at('program.log'), 'a', 0o600)
  // The shell waits until the number is noted. If this command dies before that, the program never starts.
  const child = spawn('sh', ['-c', 'read -r go && [ "$go" = go ] && exec "$0" start </dev/null', join(v.release, 'deploy/agent-commons')], { env: { ...base, ...settings(v), AC_BIND: '127.0.0.1', AC_PORT: String(port), AC_API_PASSWORD_FILE: at(v.api_password_file) }, stdio: ['pipe', log, log], detached: true })
  closeSync(log)
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  // Without a note it must not start, and the shell would wait for ever.
  try { if (child.pid) save('program.json', { ...await identity(child.pid), pid: child.pid, port, release: v.release }) } catch (error) { child.stdin.destroy(); throw error }
  child.stdin.end('go\n')
  child.unref()
  for (let i = 0; i < 150 && child.pid && child.exitCode === null && child.signalCode === null; i++) {
    if (await answers(port)) return
    await sleep(200)
  }
  await stopProgram()
  refuse('the program did not become ready, see program.log')
}

// ---- The database around an upgrade
const operator = v => ({ PGHOST: '127.0.0.1', PGPORT: String(v.db_port), PGUSER: 'ac_admin', PGDATABASE: 'agent_commons', PGPASSWORD: readSecret(at('admin-password')) })
const incomplete = v => admin(v.db_port, async c => migrationPlan((await c.query('SELECT version,sha256,variant_sha256 FROM ac_deploy.migration ORDER BY version')).rows, true, true).length > 0)
const isOpen = v => admin(v.db_port, async c => (await c.query("SELECT rolcanlogin AS open FROM pg_roles WHERE rolname='ac_api'")).rows[0].open, 'postgres')
const close = v => must('closing the database', 'psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', join(ROOT, 'deploy/upgrade-close.sql')], operator(v))
const reopen = async v => { if (!await isOpen(v)) await must('opening the database', join(ROOT, 'deploy/upgrade-open.sh'), ['cancelled'], operator(v)) }
function newPassword(name) { writeFileSync(at(name), randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx', flush: true }) }
async function fits(v) {
  const client = new pg.Client({ host: '127.0.0.1', port: v.db_port, user: 'ac_api', password: readSecret(at(v.api_password_file)), database: 'agent_commons', connectionTimeoutMillis: 5000 })
  client.on('error', () => {})
  try { await client.connect(); return true } catch (error) { if (error.code === '28P01') return false; throw error } finally { await client.end().catch(() => {}) }
}
// For the state the database is in: an upgraded one needs a new password, and an older one keeps its own.
async function openAgain(v) {
  if (await isOpen(v)) {
    if (await fits(v)) return
    if (await incomplete(v)) refuse('the api password does not match the database')
    // The step that opens the database can outlive its command and set a password that is not registered.
    await close(v)
  }
  if (await incomplete(v)) await reopen(v)
  else await openNew(v)
}
async function openNew(v) {
  const name = 'api-password-' + hex()
  newPassword(name)
  // Registered first, because that step goes on if this command dies.
  v.api_password_file = name
  save('installation.json', v)
  await must('opening the database', join(ROOT, 'deploy/upgrade-open.sh'), ['upgraded'], { ...operator(v), AC_API_PASSWORD_FILE: at(name) })
}
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
// The manifest holds the checksum of every file, so its own checksum stands for the whole backup.
async function backup(v) {
  const name = 'backup-' + hex()
  await must('the backup', 'pg_basebackup', ['-D', at(name), '-X', 'stream', '-c', 'fast', '--manifest-checksums=SHA256', '--no-password'], operator(v))
  const saved = { release: v.release, backup: name, sha256: digest(at(name + '/backup_manifest')), api_password_file: v.api_password_file }
  await verify(saved)
  return saved
}
async function verify(saved) {
  if (!existsSync(at(saved.backup + '/backup_manifest')) || digest(at(saved.backup + '/backup_manifest')) !== saved.sha256) refuse('the backup is missing or changed')
  await must('checking the backup', 'pg_verifybackup', ['-q', at(saved.backup)])
}
// The replaced database stays next to the new one. The backup was taken while the database was closed.
async function restore(v, saved, replaced = 'pgdata-replaced-' + hex(), mark = false) {
  await verify(saved)
  await stopProgram()
  await stopCluster()
  rmSync(at('pgdata-restoring'), { recursive: true, force: true })
  rmSync(at('pgdata-restored'), { recursive: true, force: true })
  cpSync(at(saved.backup), at('pgdata-restoring'), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
  chmodSync(at('pgdata-restoring'), 0o700)
  if (mark) writeFileSync(at('pgdata-restoring/' + REVOKE), '', { mode: 0o600, flag: 'wx', flush: true })
  await must('saving the copy', 'sync', [])
  renameSync(at('pgdata-restoring'), at('pgdata-restored'))
  renameSync(at('pgdata'), at(replaced))
  renameSync(at('pgdata-restored'), at('pgdata'))
  await identify(v, true)
}
function tidy(v) {
  const used = new Set([v.api_password_file, ...[v.previous, v.pending].filter(Boolean).flatMap(s => [s.backup, s.api_password_file])])
  for (const name of readdirSync(state)) if ((isPassword(name) || /^backup-[0-9a-f]{8}$/.test(name)) && !used.has(name)) rmSync(at(name), { recursive: true })
}

// Someone may have lost access after the backup, so no session from it may work again. Until they are revoked this
// file lies in the restored database, and only the rollback itself may go on.
const REVOKE = 'agent-commons-sessions-to-revoke'
const marked = () => existsSync(at('pgdata/' + REVOKE))
const exchanged = v => v.rolling_back !== null && (marked() || existsSync(at(v.rolling_back)))
const revokeAll = v => admin(v.db_port, c => c.query('UPDATE commons.session_grant SET revoked=true'))
async function finishedRollback(v) {
  if (exchanged(v)) refuse(`a rollback was interrupted. ${inspectRecovery}`)
  // It was complete except for removing the file.
  if (marked()) { await revokeAll(v); rmSync(at('pgdata/' + REVOKE)) }
  if (!v.rolling_back) return
  // It had not exchanged the database yet.
  v.rolling_back = null
  save('installation.json', v)
}

// ---- Commands
const chosen = (name, fallback) => integer(process.env[name], fallback, 1024, 65535)
const contents = () => readdirSync(state).filter(name => !/^lock(\.[0-9a-f]{8})?$/.test(name))
// An existing directory may only hold what an interrupted install has left.
function unused() {
  const names = contents()
  if (names.includes('installation.json') || (names.length && !names.includes('installing.json')) || foreign().length) refuse('this directory exists already, an installation needs a new one')
}
async function clearInterrupted() {
  await stopProgram()
  // The programs that it started may still be at work here, such as initdb.
  for (let i = 0; ; i++) {
    if (await clusterRuns()) await pgCtl('-m', 'fast', 'stop')
    if (!(await must('listing processes', 'ps', ['-A', '-ww', '-o', 'args='])).split('\n').some(line => line.includes(at('pgdata')))) break
    if (i === 300) refuse('a database program still works in this directory')
    await sleep(200)
  }
  // The note goes last, so that this can be interrupted too.
  for (const name of contents().sort((a, b) => (a === 'installing.json') - (b === 'installing.json'))) rmSync(at(name), { recursive: true })
}
async function install() {
  if (!state || !isAbsolute(state)) refuse('absolute path of the new installation required')
  if (!existsSync(dirname(state))) refuse('the parent directory must exist')
  if (realpathSync(dirname(state)) !== dirname(state)) refuse('a path without links is required')
  const v = { format: 1, id: randomUUID(), system: '', db_port: chosen('AC_DB_PORT', 55432), api_port: chosen('AC_PORT', 8787), release: ROOT, api_password_file: 'api-password', pending: null, previous: null, rolling_back: null }
  if (v.db_port === v.api_port) refuse('two different ports are required')
  try { mkdirSync(state, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  if (!lstatSync(state).isDirectory()) refuse('this directory exists already, an installation needs a new one')
  unused()
  privateState()
  return locked(state, busy, async () => {
    requireClearRecovery()
    unused()
    await clearInterrupted()
    return create(v)
  })
}
async function create(v) {
  try {
    for (const port of [v.db_port, v.api_port]) if (!await free(port)) refuse(`port ${port} is in use`)
    save('installing.json', {})
    for (const role of ['admin', 'owner', 'api']) newPassword(role + '-password')
    writeFileSync(at('pgpass'), `127.0.0.1:${v.db_port}:*:ac_admin:${readSecret(at('admin-password'))}\n`, { mode: 0o600 })
    await must('creating the database cluster', 'initdb', ['-D', at('pgdata'), '-U', 'ac_admin', '--pwfile=' + at('admin-password'), '--auth-host=scram-sha-256', '--auth-local=scram-sha-256', '--encoding=UTF8'])
    v.system = await system()
    await startCluster(v)
    const files = { AC_OWNER_PASSWORD_FILE: at('owner-password'), AC_API_PASSWORD_FILE: at('api-password') }
    await must('creating the database', 'createdb', ['agent_commons'], operator(v))
    await must('creating the roles', join(ROOT, 'deploy/init-roles.sh'), [], { ...operator(v), ...files, POSTGRES_USER: 'ac_admin', POSTGRES_DB: 'agent_commons' })
    await must('the migration', join(ROOT, 'deploy/agent-commons'), ['migrate'], { ...settings(v), AC_OWNER_PASSWORD_FILE: files.AC_OWNER_PASSWORD_FILE })
    // Fresh setup leaves the API stopped for separate owner provisioning.
    if (!await identify(v) || !await free(v.api_port)) refuse('cannot confirm database-only setup')
    save('installation.json', v)
    rmSync(at('installing.json'))
  } catch (error) {
    // If this fails too, the directory stays: something in it may still run. A repeated install clears it.
    try {
      await stopProgram()
      if (existsSync(at('pgdata'))) await stopCluster()
    } catch { throw error }
    rmSync(state, { recursive: true, force: true })
    throw error
  }
  return 'installed with database running and API stopped. Provision separately before local start.'
}
async function adopt() {
  if (existsSync(at('installation.json'))) refuse('a registration exists already')
  const { AC_LOCAL_RELEASE: release, AC_DB_PORT, AC_PORT } = process.env
  if (!AC_DB_PORT || !AC_PORT || !isRelease(release)) refuse('AC_LOCAL_RELEASE, AC_DB_PORT and AC_PORT of the running installation required')
  hasRelease(release)
  const v = { format: 1, id: randomUUID(), system: await system(), db_port: chosen('AC_DB_PORT'), api_port: chosen('AC_PORT'), release: realpathSync(release), api_password_file: 'api-password', pending: null, previous: null, rolling_back: null }
  if (!await identify(v)) refuse('start the database first')
  await incomplete(v)
  const client = new pg.Client({ host: '127.0.0.1', port: v.db_port, user: 'ac_api', password: readSecret(at('api-password')), database: 'agent_commons' })
  await client.connect().catch(() => refuse('the api password does not match the database'))
  await client.end()
  readSecret(at('owner-password'))
  save('installation.json', v)
  return 'registered as ' + v.id
}
async function start(v) {
  await identify(v, true)
  await finishedRollback(v)
  if (v.pending) refuse(`an upgrade was interrupted. ${inspectRecovery}`)
  await openAgain(v)
  await startProgram(v)
  return `running on http://127.0.0.1:${v.api_port}`
}
async function stop(v) {
  await identify(v)
  await stopProgram()
  await stopCluster()
  return 'stopped'
}
async function programStatus(v) {
  const record = readJson('program.json')
  if (!await runs(record)) return 'stopped'
  if (record.port !== v.api_port || record.release !== v.release) return 'process active, registered port or release differs'
  if (!await answers(v.api_port, 'error')) return 'process active, readiness check failed'
  return `running on http://127.0.0.1:${v.api_port}`
}
async function status(v) {
  const up = await identify(v), half = exchanged(v) ? `a rollback was interrupted. ${inspectRecovery}` : v.pending ? `an upgrade was interrupted. ${inspectRecovery}` :
    up && await isOpen(v) && !await fits(v) ? 'the database has another password than the registered one, start or upgrade corrects it' : ''
  return [`installation ${v.id}`, `release ${v.release}`, `program ${await programStatus(v)}`,
    `database ${up ? `running on port ${v.db_port}${await isOpen(v) ? '' : ', closed'}` : 'stopped'}`, `rollback ${v.previous ? 'possible' : 'not possible'}`, ...half ? [half] : []].join('\n')
}
async function upgrade(v) {
  hasRelease(v.release)
  await identify(v, true)
  await finishedRollback(v)
  // An unknown history is refused here, before anything stops.
  let migrate = await incomplete(v)
  if (v.release === ROOT && !migrate && !v.pending && await isOpen(v) && await fits(v)) { await startProgram(v); return 'this version is installed already' }
  if (!await program() && !await free(v.api_port)) refuse(`port ${v.api_port} is in use`)
  const old = v.release
  try {
    await stopProgram()
    await close(v)
    if (migrate) {
      v.pending = await backup(v)
      save('installation.json', v)
      await must('the migration', join(ROOT, 'deploy/agent-commons'), ['migrate'], { ...settings(v), AC_OWNER_PASSWORD_FILE: at('owner-password'), AC_UPGRADE_CONFIRM: 'OFFLINE_BACKUP_VERIFIED',
        AC_UPGRADE_BACKUP_FILE: at(v.pending.backup + '/backup_manifest'), AC_UPGRADE_BACKUP_SHA256: v.pending.sha256 })
    }
    await openNew(v)
    // Nobody knows this port, so nothing is written before the new program has proven that it works.
    await startProgram({ ...v, release: ROOT }, await free(0))
    await stopProgram()
  } catch (error) {
    try {
      if (v.pending && !await incomplete(v)) {
        // First the registration: after a crash it must name the password that the backup knows.
        v.api_password_file = v.pending.api_password_file
        save('installation.json', v)
        await restore(v, v.pending)
        await reopen(v)
      } else await openAgain(v)
      v.pending = null
      save('installation.json', v)
      tidy(v)
      await startProgram(v)
    } catch (second) { refuse(`${error.message}. The way back failed too: ${second.message}. Upgrade outcome unknown. ${inspectRecovery}`) }
    refuse(`${error.message}. The version from before runs again: ${old}`)
  }
  Object.assign(v, { release: ROOT, previous: v.pending, pending: null })
  save('installation.json', v)
  tidy(v)
  await startProgram(v)
  return `upgraded and running on http://127.0.0.1:${v.api_port}`
}
async function rollback(v) {
  await identify(v, true)
  if (v.pending) refuse(`an upgrade was interrupted. ${inspectRecovery}`)
  if (!v.previous) refuse('no backup from before an upgrade')
  if (process.env.AC_ROLLBACK_CONFIRM !== v.id) refuse(`everything recorded since the upgrade will be missing. Confirm with AC_ROLLBACK_CONFIRM=${v.id}`)
  const { previous } = v
  hasRelease(previous.release)
  if (!exchanged(v)) {
    await verify(previous)
    v.rolling_back = 'pgdata-replaced-' + hex()
    save('installation.json', v)
    await restore(v, previous, v.rolling_back, true)
  }
  await revokeAll(v)
  await reopen(v)
  Object.assign(v, { release: previous.release, api_password_file: previous.api_password_file, previous: null, pending: null, rolling_back: null })
  save('installation.json', v)
  rmSync(at('pgdata/' + REVOKE), { force: true })
  tidy(v)
  await startProgram(v)
  return 'the version and the data from before the upgrade run again. All sessions are revoked. Issue one for the coordinator with recover'
}
// Local mutations hold the installation lock. Any interrupted publication or request
// requires owner reconciliation, even if its metadata is missing or unreadable.
const recoveryFile = 'recovery.json'
const recoveryEvidence = name => name === recoveryFile || name.startsWith(recoveryFile + '.') || /^request-[0-9a-f]{8}$/.test(name)
function requireClearRecovery() {
  if (readdirSync(state).some(recoveryEvidence)) refuse(`unresolved recovery evidence, independent owner review required. ${inspectRecovery}`)
}
function recoveryRecord(v, operation) {
  const dir = lstatSync(state, { bigint: true })
  if (!dir.isDirectory() || realpathSync(state) !== state || dir.uid !== BigInt(process.getuid()) || (dir.mode & 0o777n) !== 0o700n)
    refuse('unverified recovery directory')
  return { format: 1, operation, state, device: String(dir.dev), inode: String(dir.ino),
    installation: v.id, system: v.system, release: v.release, port: v.api_port, database_port: v.db_port }
}
// ---- Recovery evidence preview. No lock, process inspection or traversal of requests.
const previewLimit = 'Preserve evidence for independent owner review. Completion and cleanup eligibility are unknown.'
const previewUnknown = () => refuse('unknown recovery evidence')
const previewStat = path => lstatSync(path, { bigint: true })
function samePreviewEntry(before, after) {
  for (const key of ['dev', 'ino', 'mode', 'uid', 'nlink', 'size', 'ctimeNs', 'mtimeNs'])
    if (before[key] !== after[key]) previewUnknown()
}
function previewDirectory() {
  if (!state || !isAbsolute(state) || state === '/') previewUnknown()
  let current = ''
  for (const part of state.slice(1).split('/')) {
    if (!part || part === '.' || part === '..') previewUnknown()
    current += '/' + part
    if (!previewStat(current).isDirectory()) previewUnknown()
  }
  const dir = previewStat(state)
  if (!dir.isDirectory() || dir.uid !== BigInt(process.getuid()) || (dir.mode & 0o7777n) !== 0o700n) previewUnknown()
  return dir
}

function previewMetadata(name, dir, observed) {
  const file = at(name), before = previewStat(file)
  if (observed.has(file)) samePreviewEntry(observed.get(file), before)
  if (!before.isFile() || before.uid !== dir.uid || before.nlink !== 1n ||
      (before.mode & 0o7777n) !== 0o600n || before.size > 65536n) previewUnknown()
  samePreviewEntry(dir, previewDirectory())
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants
  if (!Number.isInteger(O_RDONLY) || O_RDONLY < 0 ||
      !Number.isInteger(O_NOFOLLOW) || O_NOFOLLOW <= 0 ||
      !Number.isInteger(O_NONBLOCK) || O_NONBLOCK <= 0) previewUnknown()
  const fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    samePreviewEntry(before, fstatSync(fd, { bigint: true }))
    samePreviewEntry(dir, previewDirectory())
    const bytes = Buffer.alloc(Number(before.size) + 1)
    const n = readSync(fd, bytes, 0, bytes.length, 0)
    if (n !== Number(before.size)) previewUnknown()
    samePreviewEntry(before, fstatSync(fd, { bigint: true }))
    observed.set(file, before)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, n))
  } finally { closeSync(fd) }
}

function markerSummary(raw, registrationRaw, dir) {
  let marker
  try { marker = JSON.parse(raw) } catch { return 'malformed' }
  if (marker?.format !== 1) return 'legacy or unknown format'
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const numeric = value => typeof value === 'string' && /^[0-9]+$/.test(value)
  const validId = value => typeof value === 'string' && uuid.test(value)
  if (!validId(marker.operation) || !validId(marker.installation) || !numeric(marker.device) ||
      !numeric(marker.inode) || !numeric(marker.system) || !isRelease(marker.state) || !isRelease(marker.release) ||
      !isPort(marker.port) || !isPort(marker.database_port) || Object.keys(marker).length !== 10 ||
      JSON.stringify(marker, null, 1) + '\n' !== raw) return 'malformed'
  if (registrationRaw === null) return 'registration missing, binding unknown'
  const v = JSON.parse(registrationRaw)
  if (!validId(v?.id) || !numeric(v.system) || JSON.stringify(v, null, 1) + '\n' !== registrationRaw) previewUnknown()
  checkedRegistrationData(v)
  if (marker.state !== state || marker.device !== String(dir.dev) || marker.inode !== String(dir.ino))
    return 'directory mismatch, possible copy'
  if (marker.installation !== v.id || marker.system !== v.system || marker.release !== v.release ||
      marker.port !== v.api_port || marker.database_port !== v.db_port) return 'registration mismatch'
  return 'exact binding, possibly stale'
}

// These top-level entries can outlive an interrupted install or restore even when
// no coordinator recovery marker exists. Never inspect their contents.
function installationEvidence(names, dir, observed) {
  let temporary = 0
  const restoring = names.includes('pgdata-restoring'), restored = names.includes('pgdata-restored')
  for (const name of names) {
    const staging = name === 'pgdata-restoring' || name === 'pgdata-restored'
    const pending = /^install(ing|ation)\.json\.[0-9a-f]{8}$/.test(name)
    if (!staging && !pending && name !== 'installing.json' && name !== 'installation.json') continue
    const entry = previewStat(at(name))
    if (entry.uid !== dir.uid) previewUnknown()
    if (staging) {
      if (!entry.isDirectory() || (entry.mode & 0o7777n) !== 0o700n) previewUnknown()
    } else if (!entry.isFile() || entry.nlink !== 1n || (entry.mode & 0o7777n) !== 0o600n) previewUnknown()
    if (pending) temporary++
    observed.set(at(name), entry)
  }
  const marker = names.includes('installing.json'), registration = names.includes('installation.json')
  return [
    `installation marker: ${marker ? 'present' : 'missing'}, registration entry: ${registration ? 'present' : 'missing'}`,
    `temporary installation or registration writes: ${temporary}`,
    `restore staging: ${restoring && restored ? 'both stages present' : restoring ? 'copy in progress or interrupted' : restored ? 'staged copy present' : 'none observed'}`,
    'Readiness and retry safety have not been assessed.'
  ]
}

function recoveryPreview() {
  try {
    const dir = previewDirectory(), observed = new Map()
    const names = readdirSync(state)
    let temporary = 0, requests = 0
    for (const name of names.filter(recoveryEvidence)) {
      if (name === recoveryFile) continue
      const entry = previewStat(at(name))
      observed.set(at(name), entry)
      if (name.startsWith('request-')) {
        if (!entry.isDirectory() || entry.uid !== dir.uid || (entry.mode & 0o7777n) !== 0o700n) previewUnknown()
        requests++
      } else {
        if (!entry.isFile() || entry.uid !== dir.uid || (entry.mode & 0o7777n) !== 0o600n) previewUnknown()
        temporary++
      }
    }
    const installation = installationEvidence(names, dir, observed)
    let summary = 'missing'
    if (names.includes(recoveryFile)) {
      const raw = previewMetadata(recoveryFile, dir, observed)
      const registrationRaw = names.includes('installation.json') ? previewMetadata('installation.json', dir, observed) : null
      summary = markerSummary(raw, registrationRaw, dir)
    }
    for (const [file, before] of observed) samePreviewEntry(before, previewStat(file))
    samePreviewEntry(dir, previewDirectory())
    return [`recovery marker: ${summary}`, `temporary entries: ${temporary}`, `request directories: ${requests}`, ...installation, previewLimit].join('\n')
  } catch { return 'recovery evidence unknown\n' + previewLimit }
}

function syncStateDirectory() {
  const fd = openSync(state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function beginRecovery(v) {
  requireClearRecovery()
  const record = recoveryRecord(v, randomUUID())
  // Publish without replacement. Leave any partial evidence in place on failure.
  const temp = at(recoveryFile + '.' + hex())
  writeFileSync(temp, JSON.stringify(record, null, 1) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  linkSync(temp, at(recoveryFile))
  unlinkSync(temp)
  syncStateDirectory()
  return record
}
function finishRecovery(record) {
  const unexpected = readdirSync(state).some(name => name !== recoveryFile && recoveryEvidence(name))
  const file = at(recoveryFile), st = lstatSync(file)
  if (unexpected || !st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600 ||
      JSON.stringify(recoveryRecord(registration(), record.operation)) !== JSON.stringify(record) ||
      readFileSync(file, 'utf8') !== JSON.stringify(record, null, 1) + '\n')
    refuse(`recovery evidence changed, independent owner review required. ${inspectRecovery}`)
  unlinkSync(file)
  syncStateDirectory()
}

// Core issues a session for a revoked coordinator only in a database under a recovery name, out of reach of every program.
function requireRecoveryPreconditions(v) {
  if (v.pending) refuse(`an upgrade was interrupted. ${inspectRecovery}`)
  if (v.rolling_back || marked()) refuse(`a rollback was interrupted. ${inspectRecovery}`)
  if (readdirSync(state).some(name => ['installing.json', 'pgdata-restoring', 'pgdata-restored'].includes(name)))
    refuse(`installation or restore staging remains. ${inspectRecovery}`)
}
async function recover(v) {
  requireRecoveryPreconditions(v)
  const { AC_WORKSPACE_ID: workspace, AC_ACTOR_ID: actor, AC_SESSION_OUTPUT_DIR: output } = process.env
  if (!workspace || !actor || !output) refuse('AC_WORKSPACE_ID, AC_ACTOR_ID and a new empty AC_SESSION_OUTPUT_DIR required')
  // identify can itself start the cluster. Persist intent before invoking it.
  const record = beginRecovery(v)
  await identify(v, true)
  const { rows } = await admin(v.db_port, c => c.query(`SELECT DISTINCT ON (project_id,consumer_id) tenant_id,project_id,consumer_id,session_id FROM commons.session_grant JOIN commons.workspace_clock USING(workspace_id)
    WHERE workspace_id=$1 AND actor_id=$2 AND role_name='coordinator' AND revoked ORDER BY project_id,consumer_id,expires_at DESC`, [workspace, actor]))
  if (rows.length !== 1) {
    const reason = rows.length ? 'this coordinator has several projects or consumers' : 'no coordinator with a revoked session under this name'
    refuse(`${reason}. Recovery remains on hold. ${inspectRecovery}`)
  }
  const [{ session_id, ...scope }] = rows, request = at('request-' + hex())
  await stopProgram()
  let result, created = false
  try {
    await close(v)
    await rename(v, 'agent_commons', RECOVERY)
    mkdirSync(request, { mode: 0o700 })
    created = true
    writeFileSync(join(request, 'request.json'), JSON.stringify({ database_name: RECOVERY, operation: 'recover_coordinator', workspace_id: workspace, actor_id: actor, ...scope, previous_session_id: session_id, ttl_seconds: 86400 }), { mode: 0o600 })
    result = await run(join(v.release, 'deploy/agent-commons'), ['session'], { ...settings(v), AC_DB_NAME: RECOVERY, AC_OWNER_PASSWORD_FILE: at('owner-password'), AC_SESSION_CONFIRM: 'recover_coordinator',
      AC_SESSION_REQUEST_FILE: join(request, 'request.json'), AC_SESSION_OUTPUT_DIR: output })
  } finally {
    if (created) rmSync(request, { recursive: true })
    await identify(v, true, true)
    await openAgain(v)
    await startProgram(v)
  }
  if (result?.code !== 0) refuse('the session was refused. The workspace may have a valid one, perhaps in the output directory of an earlier try, or this output directory is not new, empty and private')
  finishRecovery(record)
  return `new session for ${actor}, valid for 24 hours: ${output}/credential`
}
const foreign = (names = readdirSync(state)) => names.filter(name => !isPassword(name) && !/^(install(ation|ing)\.json|(admin|owner)-password|pgpass|pgdata(-restoring|-restored|-replaced-[0-9a-f]{8})?|(backup|request)-[0-9a-f]{8}|postgres\.log|program\.(log|json)|lock|(lock|(installation|installing|program)\.json)\.[0-9a-f]{8}|\.s\.PGSQL\..+)$/.test(name))
// Neither marker proves how far an operation got. Do not probe or repair the cluster here.
// Keep metadata-only operations outside the controller. Recheck the same
// registration and directory after rendering, before publishing any output.
function registeredPreview(render) {
  const dir = previewDirectory(), observed = new Map()
  requireClearRecovery()
  const file = at('installation.json')
  const st = previewStat(file)
  if (!st.isFile()) refuse('unexpected registration type, independent review required')
  observed.set(file, st)
  let v
  try {
    v = JSON.parse(previewMetadata('installation.json', dir, observed))
    if (typeof v?.id !== 'string' || typeof v.system !== 'string') previewUnknown()
    checkedRegistrationData(v)
  } catch { refuse('registration unverified, independent review required') }
  const result = render(v)
  requireClearRecovery()
  samePreviewEntry(st, previewStat(file))
  samePreviewEntry(dir, previewDirectory())
  return result
}

function rollbackPreview({ id, previous, pending, rolling_back }) {
  const lines = [`installation ${id}`]
  if (rolling_back) lines.push('rollback in progress or interrupted')
  if (pending) lines.push('upgrade in progress or interrupted')
  lines.push(previous
    ? 'rollback reference recorded, previous release and physical backup unverified'
    : 'no rollback reference recorded')
  return lines.join('\n')
}

// Inventory only. Even identify() can repair an interrupted rollback outside status.
function removalPreview(v) {
  const entries = readdirSync(state, { withFileTypes: true })
  const count = foreign(entries.map(entry => entry.name)).length
  const backups = new Set()
  let replaced = 0, unexpected = 0, markers = 0
  for (const entry of entries) {
    const { name } = entry
    const backup = /^backup-[0-9a-f]{8}$/.test(name)
    const cluster = /^pgdata-replaced-[0-9a-f]{8}$/.test(name)
    const staging = name === 'pgdata-restoring' || name === 'pgdata-restored'
    if (name === 'installing.json') {
      if (entry.isFile()) markers++
      else unexpected++
    } else if (backup || cluster || staging || name === 'pgdata') {
      if (!entry.isDirectory()) unexpected++
      else if (backup) backups.add(name)
      else if (cluster) replaced++
      else if (staging) markers++
    }
  }
  const refs = [v.previous, v.pending].filter(Boolean)
  const missing = refs.filter(ref => !backups.has(ref.backup)).length
  return [`installation ${v.id}`,
    'removal would delete the entire state directory, including database, backups and replaced clusters',
    `unrecognized top-level entries: ${count}${count ? ' (removal blocked)' : ''}`,
    `registered snapshot references: rollback ${Number(!!v.previous)}, pending upgrade ${Number(!!v.pending)}, without matching directory ${missing}`,
    `observed directories: backups ${backups.size}, replaced clusters ${replaced}`,
    `incomplete operation markers: upgrade ${Number(!!v.pending)}, rollback ${Number(!!v.rolling_back)}, installation or restore staging ${markers}`,
    `unexpected entry types: ${unexpected}`,
    ...(unexpected || missing || markers || v.pending || v.rolling_back ? ['independent review required'] : []),
    'removal eligibility has not been assessed',
    'inventory only, cluster identity and backup integrity have not been checked'].join('\n')
}
async function remove(v) {
  await identify(v)
  if (process.env.AC_REMOVE_CONFIRM !== v.id) refuse(`this deletes all data of the installation. Confirm with AC_REMOVE_CONFIRM=${v.id}`)
  if (foreign().length) refuse('files that this program did not create, move them first: ' + foreign().join(', '))
  await stopProgram()
  await stopCluster()
  rmSync(state, { recursive: true })
  return 'removed'
}

try {
  requireRuntime()
  if (process.argv.length > 4) refuse('one action and one path required')
  let result
  if (action === 'recovery-preview') result = recoveryPreview()
  else if (action === 'rollback-preview') result = registeredPreview(rollbackPreview)
  else if (action === 'remove-preview') result = registeredPreview(removalPreview)
  else if (action === 'install') refuse('use install-paused and provision separately before local start')
  else if (action === 'install-paused') result = await install()
  else {
    const commands = { start, stop, upgrade, rollback, recover, remove }
    if (!commands[action] && action !== 'adopt' && action !== 'status' && action !== 'remove-preview' && action !== 'rollback-preview') refuse('usage: agent-commons local install-paused|adopt|status|start|stop|upgrade|rollback|rollback-preview|recover|recovery-preview|remove-preview|remove /absolute/path')
    privateState()
    requireClearRecovery()
    if (action === 'status') result = await status(registration())
    else result = await locked(state, busy, () => {
      requireClearRecovery()
      return action === 'adopt' ? adopt() : commands[action](registration())
    })
  }
  process.stdout.write(result + '\n')
} catch (error) {
  // Database errors carry a code and can name private details.
  process.stderr.write(`agent-commons local ${action ?? ''}: ${error?.code ? 'refused, inspect private operator state' : error.message}\n`)
  process.exitCode = 1
}
