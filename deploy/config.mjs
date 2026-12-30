// Standalone deployment boundary. No default credentials, no provider dependencies.
import { readFileSync, openSync, fstatSync, closeSync, constants } from 'node:fs'
import { createHash } from 'node:crypto'

export const version = '0.1.0-private'
export const contract = 'core-mvp-1'
// Every migration of the core, in order. Each runs only with exactly these bytes.
export const schema = [
  ['001_core', '8247e536832529cae19caa00e296636ed6198ca318b41f06372b7fbf5a20f1c1'],
  ['002_recovery', '73fd5b416e9faf8d902b10da1b0044aad29f3e58613936e8990359acf4ebb54a'],
  ['003_enrollment', '9ac11242db67fbd9dd57b0b6206bec34d6054d9e09883a1a66dfeeda58351e8a'],
  ['004_managed_recovery', 'cebc98d727863f53593e2014bde0fdf368b85a5b60751f765cdde260b64d76c0'],
  ['005_installation_revisions', '215ae7498c35ee3264a1fd0b53ba0198975a40122ff24491da157f545fba9cb5'],
  ['006_startup_receipts', 'a2f09c5f2c5818365b643523e38c12030347a2f7abbe6eacb0d8b6dec3c17ba1'],
  ['007_operator_evidence', '30569a166f2bd8620b59116e52ad0e8b0a883ba9f3c39bb5e115866e792ee23c'],
  ['008_private_contacts', 'ea866e6cc91fe170767a45699bac9f560e70c9f3e4c10c0cee2503bac08a1b61'],
  ['009_critical_hint', 'f4f73ecc02381e197a03a734f2ac443f8624cb9852ff038275d553e56ccc0963'],
  ['010_expired_worker_revocation', '4b56a09e81359caa7c01e932265d5c2721b1ac8c98c7b76858e7e07ece64650c'],
  ['011_offline_delivery', '6c63ed2147ca137e9f257475ecec955e99625a15e573ce574a6104fba5c93ed4'],
].map(([version, sha256]) => ({ version, sha256 }))
export const upgradeVariant='24ce78b28b64660090794629ca0b325b4d4deeaab86263e69ff6bf3a734705ba'
export const upgradeHelperHash='02a1f3fdd33dcaa5570357bb472a6c69d4b3377b458a65530426838df9cb8570'
export const tableNames = ['workspace_clock','project','session_grant','source_item','task','execution','resource_hold','invitation','admission_proof','bundle','offer','access_receipt','ledger_event','command_receipt','outbox','read_cursor','acknowledgment','clearance',
  'execution_clearance','startup_receipt','agent_contact','contact_change','private_message','private_content','private_received','event_position'].sort()
export const digest = data => createHash('sha256').update(data).digest('hex')
const loopback = new Set(['127.0.0.1','::1'])
function fail() { throw new Error('invalid deployment configuration') }
export function integer(value, fallback, min, max) {
  const raw = value ?? String(fallback)
  if (!/^\d+$/.test(raw)) fail()
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) fail()
  return n
}
export function requireRuntime(v = process.versions.node) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  if (!m || Number(m[1]) !== 24 || Number(m[2]) < 24) throw new Error('Node.js 24.24.0 or a newer 24.x security patch is required')
}
export function readSecret(path) {
  if (!path || !path.startsWith('/')) fail()
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  let raw
  try {
    const st=fstatSync(fd)
    if(!st.isFile() || (st.mode&0o7777)!==0o600 || st.uid!==process.getuid() || st.size>1026) fail()
    raw=readFileSync(fd,'utf8')
  } finally { closeSync(fd) }
  const value = raw.replace(/\r?\n$/, '')
  if (value.length < 24 || value.length > 1024 || /[\r\n\0]/.test(value)) fail()
  return value
}
export function dbConfig(env = process.env, role = 'ac_api') {
  if (!['ac_api','ac_owner'].includes(role) || env.PGOPTIONS || env.PGSERVICE || env.PGPASSWORD) fail()
  const host = env.AC_DB_HOST ?? '127.0.0.1'
  if (!/^[a-zA-Z0-9.:-]+$/.test(host)) fail()
  const database = env.AC_DB_NAME ?? 'agent_commons'
  if (!/^agent_commons(?:_restore_[a-z0-9_]+)?$/.test(database) || (role === 'ac_api' && database !== 'agent_commons')) fail()
  const privateContainer = env.AC_PRIVATE_CONTAINER === 'YES' && host === 'db'
  let ssl = false
  if (env.AC_DB_TLS_CA_FILE) ssl = { ca: readFileSync(env.AC_DB_TLS_CA_FILE,'utf8'), rejectUnauthorized: true }
  else if (!loopback.has(host) && !privateContainer) fail()
  return { host, port: integer(env.AC_DB_PORT,5432,1,65535), database, user: role,
    password: readSecret(role === 'ac_api' ? env.AC_API_PASSWORD_FILE : env.AC_OWNER_PASSWORD_FILE), ssl,
    application_name: `agent-commons-${role}`, max: role === 'ac_owner' ? 1 : integer(env.AC_DB_POOL,8,1,32),
    connectionTimeoutMillis: 3000, idleTimeoutMillis: 15000, statement_timeout: 8000, query_timeout: 9000 }
}
export function listenerConfig(env = process.env) {
  const host = env.AC_BIND ?? '127.0.0.1'
  if (!loopback.has(host) && !(host === '0.0.0.0' && env.AC_PRIVATE_CONTAINER === 'YES')) fail()
  return { host, port: integer(env.AC_PORT,8787,1024,65535) }
}
export async function assertRole(client, role) {
  const { rows } = await client.query(`SELECT current_user AS actual, session_user AS login,
    current_setting('server_version_num') AS pg_version, r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,r.rolreplication,
    r.rolcanlogin, EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AS has_membership
    FROM pg_roles r WHERE r.rolname=current_user`)
  const r = rows[0], pg = Number(r?.pg_version)
  if (!r || r.actual !== role || r.login !== role || pg < 160016 || pg >= 170000 || !r.rolcanlogin ||
    r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb || r.rolreplication || r.has_membership)
    throw new Error('database role or version gate failed')
}
export async function assertSchema(client) {
  const {rows} = await client.query('SELECT version,sha256,variant_sha256 FROM ac_deploy.migration ORDER BY version')
  if (migrationPlan(rows,true).length!==0) throw new Error('schema version gate failed')
  const tables = (await client.query(`SELECT c.relname AS name,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced,
    pg_get_userbyid(c.relowner) AS owner, EXISTS(SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='scoped') AS scoped
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='commons' AND c.relkind IN ('r','p') ORDER BY c.relname`)).rows
  if (JSON.stringify(tables.map(t=>t.name)) !== JSON.stringify(tableNames) ||
    tables.some(t=>!t.rls || !t.forced || !t.scoped || t.owner !== 'ac_owner')) throw new Error('schema isolation gate failed')
  if ((await client.query(`SELECT pg_get_userbyid(nspowner)='ac_owner' AS owned FROM pg_namespace WHERE nspname='commons'`)).rows[0]?.owned !== true) throw new Error('schema owner gate failed')
  // Enrollment stays off in this package: nobody can log in for it, and the API cannot read its records.
  const enrollment = (await client.query(`SELECT pg_get_userbyid(n.nspowner)='ac_owner' AND NOT has_schema_privilege('ac_api',n.oid,'USAGE')
    AND NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.relnamespace=n.oid AND c.relkind IN ('r','p','v') AND (pg_get_userbyid(c.relowner)<>'ac_owner'
      OR has_any_column_privilege('ac_api',c.oid,'SELECT,INSERT,UPDATE,REFERENCES') OR has_table_privilege('ac_api',c.oid,'DELETE,TRUNCATE,TRIGGER')))
    AND EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname='ac_enroll' AND NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
      AND NOT r.rolcreaterole AND NOT r.rolcreatedb AND NOT r.rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE r.oid IN (m.member,m.roleid))) AS closed
    FROM pg_namespace n WHERE n.nspname='enrollment'`)).rows
  if (enrollment[0]?.closed !== true) throw new Error('enrollment gate failed')
}

// Upgrading an existing database requires explicit offline approval. A 001-only ledger also needs the separately
// pinned core helper. The runtime accepts only the original migration hashes and the exact reviewed variant on 002.
export function migrationPlan(history, knownCore, approvedUpgrade=false) {
  if (history.length > schema.length || history.some((r,i) => r.version !== schema[i].version || r.sha256 !== schema[i].sha256 ||
    (r.variant_sha256 != null && (i !== 1 || r.variant_sha256 !== upgradeVariant)))) throw new Error('unexpected migration history refused')
  if ((history.length > 0) !== knownCore) throw new Error('inconsistent migration state refused')
  if (history.length > 0 && history.length < schema.length && !approvedUpgrade) throw new Error('upgrade requires offline backup confirmation')
  return schema.slice(history.length)
}
