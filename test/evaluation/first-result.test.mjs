import test from 'node:test'
import assert from 'node:assert/strict'
import { firstResults } from '../../src/evaluation/first-result.ts'

const scope = { project:'alpha', task:'primary', subject:'rev1', policy:'p1', admission:'a1' }
const plan = { ...scope, worker:'w', observer:'o', reviewer:'r', target:'source',
  admittedAt:100, cutoff:200, coverage:'complete' }
const check = at => ({...scope, issuer:'o', receipt:'q'+at, at, kind:'return', response:{task:null}})
const wait = (at,clearedAt) => ({...scope, issuer:'o', receipt:'d'+at, at,
  kind:'dependency', dependency:'dep'+at, clearedAt})
const verified = {...scope, issuer:'r', receipt:'v1', at:180, kind:'verified', target:'source', evidence:'e1'}
const one = facts => firstResults([plan],facts).results[0]
const ready = {task_id:'next',project_id:'alpha',version:1,title:'Next',state:'ready',
  next_actor_id:null,next_action:'Read',next_check_at:null,subject_id:null,policy_revision:'p1',
  missing:[],active_fence:null,lease_expires_at:null,updated_at:'2026-12-30T11:54:37Z'}

test('first result, union of waits, clipped open wait and half-open boundaries',()=>{
  const rows = [check(101),check(102),check(110),wait(110,135),wait(120,140),
    check(140),check(141),wait(170,null),check(175),verified,check(180),
    {...verified,at:190,receipt:'v2',evidence:'e2'}]
  const actual=one(rows)
  assert.deepEqual(actual,{target:'source',coverage:'complete',status:'verified',
    firstVerifiedMs:80,observedMs:80,dependencyMs:40,outsideDependencyMs:40,
    emptyReturns:4,repeatedEmptyReturns:2,checksDuringDependency:2})
  assert.deepEqual(one([...rows,...rows].reverse()),actual)
})

test('heartbeats are inert, same instant coalesces, available work ends a run',()=>{
  const polls=[check(101),{...check(101),receipt:'other'},
    {...check(105),response:{task:ready}},check(108)]
  const pulses=Array.from({length:90},(_,i)=>({...scope,issuer:'o',receipt:'h'+i,kind:'heartbeat',at:100+i}))
  assert.deepEqual(one([...polls,...pulses]),one(polls))
  assert.equal(one(polls).emptyReturns,2)
  assert.equal(one(polls).repeatedEmptyReturns,0)
  assert.equal(one(pulses).firstVerifiedMs,null)
  assert.throws(()=>one([check(101),{...check(101),receipt:'other',response:{task:ready}}]))
})

test('four synthetic scopes retain source, runtime, publication and censored hold',()=>{
  const plans=['source','runtime','published','runtime'].map((target,i)=>({
    ...plan,target,project:'project'+i,admission:'admit'+i,worker:'worker'+i}))
  const rows=plans.map(({project,admission,target},i)=>i===3
    ? {...wait(100,null),project,admission}
    : {...verified,project,admission,target,receipt:'r'+i,evidence:'proof'+i})
  const report=firstResults(plans,rows)
  assert.equal(report.authority,'none')
  assert.equal(report.can_execute,false)
  assert.deepEqual(report.results.map(r=>r.firstVerifiedMs),[80,80,80,null])
  assert.equal(report.results[3].status,'censored')
  assert.equal(report.results[3].dependencyMs,100)
  assert.equal(report.results[3].outsideDependencyMs,0)
  assert.throws(()=>firstResults(plans,[...rows,{...rows[1],receipt:'other',evidence:'proof0'}]))
})

test('partial coverage does not substitute a late observation for first',()=>{
  const [unknown]=firstResults([{...plan,coverage:'partial'}],[verified]).results
  assert.equal(unknown.status,'unknown')
  for(const [k,v] of Object.entries(unknown)) if(!['target','status','coverage'].includes(k)) assert.equal(v,null)
  assert.equal(one([{...verified,at:100}]).firstVerifiedMs,0)
  assert.equal(one([]).observedMs,100)
})

test('reject conflicting replay, stale targets, self assertions and malformed reads',()=>{
  for(const patch of [{at:179},{subject:'old'},{task:'other'},{policy:'old'},{project:'other'},
    {issuer:'w'},{target:'published'},{at:99},{at:200},{receipt:'duplicate'}])
    assert.throws(()=>one([verified,{...verified,...patch}]))
  assert.throws(()=>one([{...wait(101,120),issuer:'w'}]))
  assert.throws(()=>one([wait(110,109)]))
  for(const patch of [{state:'blocked'},{active_fence:1},{project_id:'other'}])
    assert.throws(()=>one([{...check(101),response:{task:{...ready,...patch}}}]))
  assert.throws(()=>firstResults([plan,{...plan,admission:'repeat'}],[]))
})
