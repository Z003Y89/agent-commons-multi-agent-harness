// Explicit offline operator action. No autofill, role selection, provider admission or token export.
import { randomBytes } from 'node:crypto'
import { openSync, fstatSync, readSync, writeFileSync, fsyncSync, closeSync, lstatSync, realpathSync, readdirSync, constants, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { issueOfflineSession } from '../src/core/session-admin.ts'
import { assertRole, assertSchema, dbConfig, digest, requireRuntime } from './config.mjs'

const deny=()=>{throw new Error('offline session refused or uncertain; inspect private receipt before any retry')}
const identifier=/^[a-z][a-z0-9_-]{1,95}$/
const required=['database_name','operation','tenant_id','workspace_id','project_id','actor_id','consumer_id','previous_session_id','ttl_seconds']
function ancestry(path){
  if(typeof path!=='string'||!path.startsWith('/')||realpathSync(path)!==resolve(path))deny()
  for(let p=path;;p=dirname(p)){
    const st=lstatSync(p);if(!st.isDirectory()||![0,process.getuid()].includes(st.uid)||((st.mode&0o022)&&!(st.uid===0&&(st.mode&0o1000))))deny()
    if(existsSync(join(p,'.git')))deny()
    if(dirname(p)===p)break
  }
  return resolve(path)
}
function privateDir(path){
  ancestry(path);const st=lstatSync(path)
  if(st.uid!==process.getuid()||(st.mode&0o7777)!==0o700)deny()
  return path
}
function same(a,b){return ['dev','ino','size','mode','uid','nlink','mtimeNs','ctimeNs'].every(k=>a[k]===b[k])}
export function readRequest(path){
  if(typeof path!=='string'||!path.startsWith('/')||realpathSync(path)!==resolve(path))deny()
  privateDir(dirname(path))
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const st=fstatSync(fd,{bigint:true})
    if(!st.isFile()||st.uid!==BigInt(process.getuid())||(st.mode&0o7777n)!==0o600n||st.nlink!==1n||st.size>4096n)deny()
    const bytes=Buffer.alloc(Number(st.size)+1);let n=0
    while(n<bytes.length){const got=readSync(fd,bytes,n,bytes.length-n,null);if(!got)break;n+=got}
    const after=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});privateDir(dirname(path))
    if(n!==Number(st.size)||!same(st,after)||!same(st,named))deny()
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n))
    // Values are scalar identifiers only. Count every key token to reject duplicate (even escaped) keys.
    if((raw.match(/"(?:[^"\\]|\\.)*"\s*:/g)??[]).length!==required.length)deny()
    return JSON.parse(raw)
  } finally {closeSync(fd)}
}
export function validateRequest(input,env){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==required.length||!required.every(k=>Object.hasOwn(input,k)))deny()
  const {database_name:database,operation,previous_session_id:previous,ttl_seconds:ttl,...ids}=input
  if(!['renew','issue_worker','recover_coordinator'].includes(operation)||env.AC_SESSION_CONFIRM!==operation||env.AC_DB_NAME!==database)deny()
  if(operation==='recover_coordinator'?!/^agent_commons_restore_[a-z0-9_]+$/.test(database):database!=='agent_commons')deny()
  if(typeof database!=='string'||Object.values(ids).some(v=>typeof v!=='string'||!identifier.test(v)))deny()
  if(operation==='issue_worker'?previous!==null:typeof previous!=='string'||!identifier.test(previous))deny()
  if(!Number.isSafeInteger(ttl)||ttl<60||ttl>604800)deny()
  // Core accepts only these exact fields; the wrapper cannot choose role or supply caller token.
  return {operation,...ids,previous_session_id:previous,ttl_seconds:ttl}
}
function writeNew(dir,name,bytes){
  privateDir(dir)
  const target=join(dir,name),fd=openSync(target,'wx',0o600)
  try{writeFileSync(fd,bytes);fsyncSync(fd)}finally{closeSync(fd)}
  const dfd=openSync(dir,'r');try{fsyncSync(dfd)}finally{closeSync(dfd)}
}
function receiptOf(result,request){
  if(!result||!identifier.test(result.session_id)||result.session_id===request.previous_session_id||
    !['worker','observer','coordinator'].includes(result.role_name)||
    (request.operation==='issue_worker'&&result.role_name!=='worker')||
    (request.operation==='recover_coordinator'&&result.role_name!=='coordinator')||
    !(result.expires_at instanceof Date)||!Number.isFinite(result.expires_at.getTime()))deny()
  return {session_id:result.session_id,role_name:result.role_name,expires_at:result.expires_at.toISOString()}
}
// Run exact core function on caller-provided verified owner connection; no database setup or promotion.
// Export for synthetic fixture tests. No secret is returned to the caller.
export async function executeSession(client,input,env){
  const request=validateRequest(input,env),out=privateDir(env.AC_SESSION_OUTPUT_DIR)
  if(readdirSync(out).length!==0)deny()
  const token=randomBytes(32).toString('hex'),hash=digest(token)
  const pending={version:1,status:'pending',database_name:input.database_name,request,token_hash:hash,created_at:new Date().toISOString()}
  // Both protected immutable artifacts must exist and be flushed before the mutation.
  // Never delete/overwrite them after any ambiguity. A fresh command requires a new empty directory.
  writeNew(out,'credential',token+'\n')
  writeNew(out,'pending.json',JSON.stringify(pending)+'\n')
  const result=await issueOfflineSession(client,{...request,token_hash:hash})
  const confirmed=receiptOf(result,request)
  writeNew(out,'confirmed.json',JSON.stringify({version:1,status:'confirmed',database_name:input.database_name,request,token_hash:hash,...confirmed})+'\n')
  return {status:'confirmed'}
}
async function main(){
  let pool,client
  try{
    requireRuntime()
    if(process.argv.length!==2)deny()
    const env=process.env,input=readRequest(env.AC_SESSION_REQUEST_FILE)
    validateRequest(input,env)
    // New dedicated non-superuser owner connection; assert before credential mint and DB transaction.
    const {default:pg}=await import('pg')
    pool=new pg.Pool(dbConfig(env,'ac_owner'))
    client=await pool.connect();await assertRole(client,'ac_owner');await assertSchema(client)
    await executeSession(client,input,env)
    process.stdout.write('offline session confirmed; inspect protected output receipt\n')
  }catch{process.stderr.write('offline session refused or uncertain; inspect protected output and database state before any retry\n');process.exitCode=1}
  finally{client?.release();await pool?.end()}
}
if(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url))await main()
