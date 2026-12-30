// Local operator bootstrap for one workspace/project/coordinator, not an admission adapter.
// This creates only explicitly named rows and a proposed-source record; never proves eligibility or grants worker admission.
import pg from 'pg'
import { randomBytes } from 'node:crypto'
import { openSync, writeFileSync, fsyncSync, closeSync } from 'node:fs'
import { assertRole, assertSchema, dbConfig, digest, integer, requireRuntime } from './config.mjs'
const ids=['AC_WORKSPACE_ID','AC_TENANT_ID','AC_PROJECT_ID','AC_ACTOR_ID','AC_CONSUMER_ID','AC_POLICY_REVISION','AC_SOURCE_ID','AC_REQUEST_KEY']
let pool,client,begun=false
try {
 requireRuntime()
 if(process.env.AC_PROVISION_CONFIRM!=='NEW_WORKSPACE_ONLY')throw new Error('explicit new workspace confirmation required')
 const values=ids.map(k=>process.env[k]); const isId=v=>typeof v==='string' && /^[a-z][a-z0-9_-]{1,95}$/.test(v)
 if(!values.every(isId))throw new Error('invalid explicit ids')
 const [workspace,tenant,project,actor,consumer,policy,source,request]=values
 const criteria=(process.env.AC_CRITERIA??'').split(',')
 if(criteria.length>32||!criteria.every(isId)||new Set(criteria).size!==criteria.length)throw new Error('invalid criteria')
 const expires=integer(process.env.AC_SESSION_HOURS,24,1,168)
 const file=process.env.AC_NEW_TOKEN_FILE
 if(!file || !file.startsWith('/'))throw new Error('absolute new token file required')
 pool=new pg.Pool(dbConfig(process.env,'ac_owner'));client=await pool.connect();await assertRole(client,'ac_owner');await assertSchema(client)
 const token=randomBytes(32).toString('hex'),session='sess_'+randomBytes(16).toString('hex')
 // Keep this exclusive file if DB commit outcome is uncertain; do not overwrite or automatically regenerate.
 const fd=openSync(file,'wx',0o600);try { writeFileSync(fd,token+'\n');fsyncSync(fd) } finally { closeSync(fd) }
 await client.query('BEGIN');begun=true
 await client.query("SET LOCAL search_path=commons,pg_catalog; SELECT 1")
 await client.query("SELECT set_config('app.workspace_id',$1,true)",[workspace])
 await client.query('INSERT INTO workspace_clock(workspace_id,tenant_id) VALUES($1,$2)',[workspace,tenant])
 await client.query('INSERT INTO project(workspace_id,project_id,policy_revision,criteria) VALUES($1,$2,$3,$4)',[workspace,project,policy,criteria])
 await client.query(`INSERT INTO session_grant(workspace_id,project_id,actor_id,session_id,token_hash,role_name,consumer_id,expires_at)
 VALUES($1,$2,$3,$4,$5,'coordinator',$6,clock_timestamp()+make_interval(hours=>$7))`,[workspace,project,actor,session,digest(token),consumer,expires])
 await client.query('INSERT INTO source_item(workspace_id,project_id,source_id,request_key,resource_id,eligible) VALUES($1,$2,$3,$4,$5,false)',[workspace,project,source,request,'resource_manual_'+digest(source).slice(0,40)])
 await client.query('COMMIT');begun=false;process.stdout.write('new workspace and proposed-only source created; coordinator token saved to exclusive private file\n')
}catch {if(begun)await client?.query('ROLLBACK').catch(()=>undefined);process.stderr.write('provision refused or uncertain; inspect operator database state and token file before any retry\n');process.exitCode=1}
finally{client?.release();await pool?.end()}
