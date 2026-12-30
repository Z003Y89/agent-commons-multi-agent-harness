// Explicit operator invocation only. No implicit application startup migration.
import pg from 'pg'
import { readFileSync, createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { assertRole, assertSchema, dbConfig, digest, requireRuntime, migrationPlan, schema, upgradeVariant, upgradeHelperHash } from './config.mjs'
let pool, client, begun=false
try {
  requireRuntime()
  // A large history takes minutes. The limits of single requests do not apply here.
  pool=new pg.Pool({...dbConfig(process.env,'ac_owner'),query_timeout:31*60000})
  client=await pool.connect(); await assertRole(client,'ac_owner')
  await client.query('BEGIN'); begun=true
  await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30min'")
  await client.query("SELECT pg_advisory_xact_lock(hashtext('agent-commons-schema-migrations'))")
  const known=(await client.query("SELECT to_regnamespace('ac_deploy') IS NOT NULL AS meta,to_regnamespace('commons') IS NOT NULL AS core")).rows[0]
  if (!known.meta && known.core) throw new Error('untracked existing schema refused')
  if (!known.meta) {
    // This dedicated database must not already contain foreign application tables.
    const existing=(await client.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'`)).rows[0].n
    if(existing!==0) throw new Error('nonempty database refused')
    await client.query(`CREATE SCHEMA ac_deploy; REVOKE ALL ON SCHEMA ac_deploy FROM PUBLIC;
      CREATE TABLE ac_deploy.migration(version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp());
      GRANT USAGE ON SCHEMA ac_deploy TO ac_api; GRANT SELECT ON ac_deploy.migration TO ac_api`)
  }
  // Existing R1/R2 ledgers lacked a variant column. Add nullable evidence column transactionally;
  // never edit any existing historical row or replay a recorded 002.
  await client.query('ALTER TABLE ac_deploy.migration ADD COLUMN IF NOT EXISTS variant_sha256 text')
  const history=(await client.query('SELECT version,sha256,variant_sha256 FROM ac_deploy.migration ORDER BY version')).rows
  const approved=process.env.AC_UPGRADE_CONFIRM==='OFFLINE_BACKUP_VERIFIED'
  const plan=migrationPlan(history,known.core,approved)
  // Verify ALL source hashes even on repeated invocation; fail closed on tampering.
  for(const entry of schema) {
    if(digest(readFileSync(new URL('../migrations/'+entry.version+'.sql',import.meta.url)))!==entry.sha256) throw new Error('migration hash mismatch')
  }
  let upgradeBody
  if(history.length && plan.length) {
    // The database itself keeps every old program out, wherever it runs. Everyone may read both facts.
    const open=(await client.query(`SELECT NOT EXISTS(SELECT FROM pg_roles WHERE rolname='ac_enroll')
      OR EXISTS(SELECT FROM pg_roles WHERE rolname='ac_api' AND rolcanlogin) OR EXISTS(SELECT FROM pg_stat_activity WHERE usename='ac_api') AS open`)).rows[0].open
    if(open) throw new Error('the program can still use this database, run deploy/upgrade-close.sql as ac_admin first')
    const backup=process.env.AC_UPGRADE_BACKUP_FILE, expected=process.env.AC_UPGRADE_BACKUP_SHA256
    if(!backup?.startsWith('/') || !/^[0-9a-f]{64}$/.test(expected??'')) throw new Error('independently recorded backup receipt required')
    const h=createHash('sha256'); for await(const chunk of createReadStream(backup)) h.update(chunk)
    if(h.digest('hex')!==expected) throw new Error('upgrade backup hash mismatch')
  }
  if(history.length===1) {
    const helper=new URL('../src/storage/upgrade.ts',import.meta.url)
    if(digest(readFileSync(helper))!==upgradeHelperHash) throw new Error('upgrade helper hash mismatch')
    const {populatedUpgradeSql}=await import(helper.href)
    upgradeBody=populatedUpgradeSql(readFileSync(new URL('../migrations/002_recovery.sql',import.meta.url),'utf8'))
    if(digest(upgradeBody)!==upgradeVariant) throw new Error('generated upgrade variant hash mismatch')
  }
  for(const entry of plan) {
    const raw=readFileSync(new URL('../migrations/'+entry.version+'.sql',import.meta.url))
    if(digest(raw)!==entry.sha256) throw new Error('migration hash mismatch')
    // All exact migrations have a BEGIN/COMMIT envelope. Execute its body in this same transaction as the release ledger.
    const sql=raw.toString('utf8');const match=/^(?:--[^\n]*\n)*BEGIN;\n([\s\S]*)\nCOMMIT;\s*$/.exec(sql)
    if(!match) throw new Error('migration envelope unsupported')
    const variant=entry.version==='002_recovery'?upgradeBody:undefined
    await client.query(variant??match[1])
    await client.query('INSERT INTO ac_deploy.migration(version,sha256,variant_sha256) VALUES($1,$2,$3)',[entry.version,entry.sha256,variant?upgradeVariant:null])
  }
  await assertSchema(client); await client.query('COMMIT'); begun=false
  process.stdout.write('migration schema verified\n')
} catch(error) {if(begun)await client?.query('ROLLBACK').catch(()=>undefined)
  // Only this program's own fixed reasons. Database and file errors carry a code and can name private details.
  process.stderr.write(`migration refused or rolled back; ${error?.code?'inspect private operator state':error?.message}\n`);process.exitCode=1}
finally {client?.release();await pool?.end()}
