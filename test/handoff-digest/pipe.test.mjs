import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { human } from '../../src/cli/render.ts'

const path = fileURLToPath(new URL('../../src/handoff-digest/main.mjs',import.meta.url))
const read = (command,data) => ({schema:'agent-commons-cli/1',ok:true,command,data,attempts:1})
const task = (state,task_id) => ({
  project_id:'project_one',task_id,state,title:'private-title',version:4,
  updated_at:'2026-12-30T09:00:00Z',next_actor_id:'contact_one',next_action:'private-action',
  next_check_at:'2026-12-30T11:00:00Z',active_fence:null,lease_expires_at:null,
  subject_id:null,policy_revision:'policy_one',missing:[]
})
const offer = (id='offer_one') => ({notice_id:id,kind:'offer',reference_id:'task_offer',
  at:'2026-12-30T09:00:00Z',summary:`handoff ${id} (access receipt required to accept)`})
const brief = (minute,changes={}) => read('brief',{
  actor_id:'actor_one',as_of:`2026-12-30T10:0${minute}:00Z`,coverage:'current',cursor:'private-cursor',
  must_fetch:[],primary:null,can_execute:false,notices:[offer()],...changes
})
const run = rows => {
  const result = spawnSync(process.execPath,[path,'project_one'],{
    input:rows.map(r=>JSON.stringify(r)).join('\n'),encoding:'utf8',timeout:3000})
  assert.doesNotMatch(result.stdout+result.stderr,/private-/)
  return result
}

test('count repeated offer rows against the local edition human renderer',()=>{
  const rows = [brief(1),brief(2),brief(3)]
  const before = rows.map(r=>human(r.command,r.data)).join('\n')
  const {status,stdout} = run(rows)
  assert.equal(status,0)
  assert.equal(before.match(/handoff offer_one/g).length,3)
  assert.equal(stdout.match(/Handoff offer_one/g).length,1)
  assert.match(stdout,/unchanged in 3 consecutive/)
  assert.match(stdout,/required receipt/)
  assert.match(stdout,/No ready candidate/)
})

test('replaced, changed and disappearing offers do not carry over',()=>{
  for (const notices of [[offer('offer_two')], [{...offer(),at:'2026-12-30T09:59:59Z'}],[]]) {
    assert.match(run([brief(1),brief(2,{notices}),brief(3)]).stdout,/unchanged in 1 consecutive/)
  }
  const {stdout} = run([brief(1),brief(2,{notices:[]})])
  assert.doesNotMatch(stdout,/offer_one|accepted/)
})

test('blocked and pending reviews stay separate from an unrelated ready suggestion',()=>{
  const saved = [read('task',task('blocked','task_block')),read('task',task('in_review','task_review'))]
  const {stdout} = run([...saved,brief(2,{primary:task('ready','task_next'),notices:[]})])
  assert.match(stdout,/task_block v4 · Blocked.*contact_one/)
  assert.match(stdout,/task_review v4 · Review pending/)
  assert.match(stdout,/Ready candidate in the final brief · task_next v4/)
  assert.match(run([...saved,brief(2,{notices:[]})]).stdout,/No ready candidate/)
  assert.match(run([brief(2,{primary:task('ready','task_offer')})]).stdout,/Hold the candidate/)
})

test('held or inconsistent input cannot yield actionable work',()=>{
  for (const changes of [{coverage:'partial'},{coverage:'stale'},{must_fetch:['source_one']},
    {notices:[{...offer(),kind:'stop'}]},{notices:[{...offer(),kind:'conflict'}]}]) {
    const {stdout} = run([brief(1,{primary:task('ready','task_next'),...changes})])
    assert.match(stdout,/Hold/)
    assert.doesNotMatch(stdout,/Ready candidate|Handoff/)
  }
  for (const rows of [[brief(2),brief(1)],[brief(1),brief(2,{actor_id:'actor_two'})],
    [brief(1,{can_execute:true})],[brief(1,{primary:{...task('ready','task_next'),project_id:'project_two'}})],
    [read('task',task('blocked','task_next')),brief(2,{primary:task('ready','task_next')})],
    [read('next-ready',{task:null})],[read('task',task('ready','task_next'))]]) {
    const result = run(rows)
    assert.equal(result.status,2)
    assert.equal(result.stdout,'')
  }
})

test('newer usable primary retires the blocker without reviving old suggestions',()=>{
  const primary = {...task('ready','task_next'),version:5}
  const rows = [read('task',task('blocked','task_next')),brief(1,{primary})]
  const empty = run([...rows,brief(2)])
  assert.equal(empty.status,0)
  assert.match(empty.stdout,/No ready candidate/)
  assert.doesNotMatch(empty.stdout,/Blocked|Ready candidate/)
  const stale = run([...rows,brief(2,{coverage:'stale'})])
  assert.match(stale.stdout,/Hold/)
  assert.doesNotMatch(stale.stdout,/Ready candidate|Handoff/)
  for (const patch of [{version:4},{version:6,updated_at:'2026-12-30T08:00:00Z'},
    {active_fence:1},{lease_expires_at:'2026-12-30T11:00:00Z'}]) {
    const result = run([...rows,brief(2,{primary:{...primary,...patch}})])
    assert.equal(result.status,2)
    assert.equal(result.stdout,'')
  }
})

test('even a consistent active lease grants no authority',()=>{
  const primary = {...task('active','task_next'),active_fence:3,lease_expires_at:'2026-12-30T10:05:00Z'}
  const active = run([brief(1,{primary,can_execute:true})])
  assert.match(active.stdout,/No claim, acceptance or editing authority/)
  assert.match(active.stdout,/Active task recorded/)
  assert.doesNotMatch(active.stdout,/Ready candidate/)
  assert.equal(run([brief(5,{primary,can_execute:true})]).status,2)
})

// Run the actual CLI parser, response checks and JSON renderer in a separate
// process. Only the HTTP request is replaced. No socket or real environment.
function cli(command,body) {
  const script = `
    import http from 'node:http'
    import https from 'node:https'
    import { EventEmitter } from 'node:events'
    import { Readable } from 'node:stream'
    import { readFileSync } from 'node:fs'
    const body = readFileSync(0)
    http.request = https.request = (url,opts) => {
      if (opts.method !== 'GET' || url.pathname !== '/v1/workspaces/local_test/'+process.argv[2]) throw Error()
      const req = Object.assign(new EventEmitter(), {setHeader(){},destroy(){}})
      queueMicrotask(()=>req.emit('response',Object.assign(Readable.from([body]),{
        statusCode:200,headers:{'content-type':'application/json','x-agent-commons-contract':'core-mvp-1'}
      })))
      return req
    }
    await import('./src/cli/main.ts')
  `
  const result = spawnSync(process.execPath,['--input-type=module','-e',script,'client',command,'--json'],{
    cwd:new URL('../../',import.meta.url),timeout:3000,input:JSON.stringify(body),encoding:'utf8',
    env:{AC_WORKSPACE_ID:'local_test',AC_CONSUMER_ID:'local_reader',AC_TOKEN:'synthetic_fixture_only'}})
  const row = JSON.parse(result.stdout)
  assert.equal(row.command,command)
  assert.equal(row.ok,result.status===0)
  return row
}

test('offline CLI output feeds the digest and shares the queue readiness check',()=>{
  const candidate = task('ready','task_next')
  for (const value of [null,candidate]) assert.equal(cli('next-ready',{task:value}).ok,true)
  for (const value of [task('blocked','task_next'),{...candidate,active_fence:1}])
    assert.equal(cli('next-ready',{task:value}).error.code,'invalid_response')
  const rows = [1,2].map(m=>cli('brief',brief(m,{primary:candidate}).data))
  const report = run(rows)
  assert.equal(report.status,0)
  assert.match(report.stdout,/unchanged in 2 consecutive/)
  assert.match(report.stdout,/Ready candidate in the final brief · task_next v4/)
})
