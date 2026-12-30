import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {Session} from '../storage/session.ts'
import {next,view,type Task} from '../storage/tasks.ts'
import {isReadyTask} from '../cli/responses.ts'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {brief} from './reads.ts'
import {human,json} from '../cli/render.ts'

// One process, separate idle sessions. Only the two SELECT shapes are scripted.
function queue(){
  const pool={} as Session['pool']
  const rows=['task_a','task_b','task_c'].map(task_id=>({task_id,version:'1'}))
  const seen:string[]=[]
  const changes=new Map<string,Partial<Task>>()
  function session(actor:string,hook?:(id:string)=>Promise<void>){
    const client={async query(sql:string,params:unknown[]){
      assert.match(sql,/^SELECT /)
      assert.doesNotMatch(sql,/FOR UPDATE/)
      if(sql.startsWith('SELECT t.task_id,t.version')){
        assert.deepEqual(params.slice(0,6),['ws_a','project_a','policy_a',actor,actor+'_session','1'])
        assert.match(sql,/FROM resource_hold/)
        assert.match(sql,/FROM invitation/)
        assert.match(sql,/FROM execution/)
        return {rows:rows.map(row=>({...row}))}
      }
      const id=String(params[2])
      seen.push(id)
      await hook?.(id)
      return {rows:[{...rows.find(row=>row.task_id===id),project_id:'project_a',
        policy_revision:'policy_a',eligible:true,state:'ready',next_action:'Read checkpoint',
        title:'Synthetic work',next_actor_id:null,next_check_at:null,updated_at:new Date(1234),
        missing:[],live:false,...changes.get(id)}]}
    }}
    const s:Session={pool,client:client as unknown as Session['client'],workspace_id:'ws_a',
      project_id:'project_a',actor_id:actor,session_id:actor+'_session',consumer_id:'consumer_a',
      role_name:'worker',paused:false,grant_revision:'1',policy_revision:'policy_a',
      last_seq:'0',criteria:[],deadlines:[]}
    return s
  }
  async function read(actor:string,hook?:(id:string)=>Promise<void>){
    const s=session(actor,hook)
    const result=await next(s)
    const data=JSON.parse(JSON.stringify({task:result?view(s,result):null}))
    assert.ok(isReadyTask(data))
    if(result)assert.match(human('next-ready',data),/Not claimed/)
    return result?.task_id??null
  }
  return {rows,seen,read,changes,session}
}

test('new versions immediately return to priority order for a different idle worker',async()=>{
  const {rows,read,seen}=queue()
  for(let i=1;i<=20;i++){
    rows[0].version=String(i)
    await read(i%2?'worker_a':'worker_b')
  }
  assert.equal(seen.filter(id=>id==='task_a').length,20)
  assert.equal(seen.length,20)
})

test('same-version concurrent reads still spread suggestions without creating claims',async()=>{
  const {read}=queue()
  const ids=await Promise.all(['worker_a','worker_b','worker_c'].map(actor=>read(actor)))
  assert.equal(new Set(ids).size,3)
  assert.equal(await read('worker_d'),'task_a')
})

for(const patch of [{version:'2'},{state:'blocked'},{eligible:false},{policy_revision:'policy_old'}]){
  test('one stale candidate can be skipped '+JSON.stringify(patch),async()=>{
    const {changes,read,seen}=queue()
    changes.set('task_a',patch)
    assert.equal(await read('worker_a'),'task_b')
    assert.deepEqual(seen,['task_a','task_b'])
    changes.clear()
    assert.equal(await read('worker_b'),'task_a')
  })
}

test('stop after two stale rows even when there is more work',async()=>{
  const {changes,read,seen}=queue()
  changes.set('task_a',{state:'active'})
  changes.set('task_b',{eligible:false})
  assert.equal(await read('worker_a'),null)
  assert.deepEqual(seen,['task_a','task_b'])
})

test('failed read propagates and never hides unseen work',async()=>{
  const {read,seen}=queue()
  await assert.rejects(read('worker_a',async()=>{throw Error('unavailable')}),/unavailable/)
  assert.equal(await read('worker_b'),'task_a')
  assert.deepEqual(seen,['task_a','task_a'])
})

test('an older projection cannot clear a newer suggestion',async()=>{
  const {read,rows}=queue()
  const first=await read('worker_a',async id=>{
    if(id!=='task_a')return
    rows[0].version='2'
    assert.equal(await read('worker_b'),'task_a')
  })
  assert.equal(first,'task_b')
  assert.equal(await read('worker_c'),'task_c')
})

test('the local handoff command receives a usable replacement in one brief',async()=>{
  const {session,changes,seen}=queue()
  changes.set('task_a',{state:'blocked'})
  const s=session('worker_a')
  const select=s.client.query.bind(s.client) as unknown as (sql:string,args:unknown[])=>Promise<unknown>
  let cursors=0
  s.client.query=(async(sql:string,args:unknown[])=>{
    if(sql.startsWith('SELECT clock_timestamp'))return {rows:[{now:new Date(2000)}]}
    if(sql.startsWith('SELECT task_id FROM execution') || sql.includes('FROM invitation i JOIN task'))
      return {rows:[]}
    if(sql.startsWith('INSERT INTO read_cursor')){ cursors++;return {rows:[]} }
    return select(sql,args)
  }) as Session['client']['query']
  const data=await brief(s)
  assert.equal(data.can_execute,false)
  assert.equal(cursors,1)
  assert.deepEqual(seen,['task_a','task_b'])
  const command=fileURLToPath(new URL('../handoff-digest/main.mjs',import.meta.url))
  const output=execFileSync(process.execPath,[command,'project_a'],{
    input:json({schema:'agent-commons-cli/1',command:'brief',ok:true,data}),encoding:'utf8',env:{}
  })
  assert.match(output,/Ready candidate in the final brief · task_b v1. Confirm current eligibility before claiming/)
})
