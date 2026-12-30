// Offline adjudicated snapshots only. Never derive acceptance from queue reads.
import { isReadyTask } from '../cli/responses.ts'

type Binding = Readonly<{
  project: string
  task: string
  subject: string
  policy: string
  admission: string
}>
type Target = 'source' | 'runtime' | 'published'
export type Trial = Binding & Readonly<{
  worker: string
  observer: string
  reviewer: string
  target: Target
  admittedAt: number
  cutoff: number
  coverage: 'complete' | 'partial'
}>
export type Fact = Binding & Readonly<{
  receipt: string
  issuer: string
  at: number
}> & (
  | { kind: 'verified', target: Target, evidence: string }
  | { kind: 'dependency', dependency: string, clearedAt: number | null }
  | { kind: 'return', response: unknown }
  | { kind: 'heartbeat' }
)

function requireFact(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid first-result snapshot')
}
const id = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9._-]{1,96}$/.test(v)
const ms = (v: number) => Number.isSafeInteger(v) && v >= 0
const binding = ['project','task','subject','policy','admission'] as const

/** Replace the preceding snapshot. Receipts are canonical observer IDs, never worker IDs. */
export function firstResults(plans: readonly Trial[], facts: readonly Fact[]) {
  requireFact(Array.isArray(plans) && plans.length <= 256 &&
    Array.isArray(facts) && facts.length <= 10000)
  const trials = new Map<string, Trial>()
  const tasks = new Set<string>()
  const reserved = new Set<string>()
  const seen = new Map<string, string>()
  const groups = new Map<string, Fact[]>()
  for (const p of plans) {
    requireFact(p && binding.every(k => id(p[k])) && ms(p.admittedAt) &&
      ms(p.cutoff) && p.admittedAt < p.cutoff &&
      ['source','runtime','published'].includes(p.target) &&
      ['complete','partial'].includes(p.coverage))
    const roles = [p.worker,p.observer,p.reviewer]
    const task = p.project + '/' + p.task
    requireFact(roles.every(id) && new Set(roles).size === 3 &&
      !tasks.has(task) && !reserved.has(p.admission))
    tasks.add(task)
    reserved.add(p.admission)
    trials.set(p.admission,p)
    groups.set(p.admission,[])
  }
  for (const f of facts) {
    const p = trials.get(f?.admission)
    requireFact(p && binding.every(k => f[k] === p[k]) && id(f.receipt) &&
      ms(f.at) && p.admittedAt <= f.at && f.at < p.cutoff &&
      f.issuer === (f.kind === 'verified' ? p.reviewer : p.observer))
    // Canonicalize the metric-bearing fields before comparing repeated deliveries.
    const key: unknown[] = [f.admission,f.kind,f.at]
    switch (f.kind) {
      case 'verified':
        requireFact(f.target === p.target && id(f.evidence))
        key.push(f.evidence)
        break
      case 'dependency':
        requireFact(id(f.dependency) && (f.clearedAt === null ||
          (ms(f.clearedAt) && f.clearedAt > f.at && f.clearedAt <= p.cutoff)))
        key.push(f.dependency,f.clearedAt)
        break
      case 'return': {
        requireFact(isReadyTask(f.response))
        const { task } = f.response as { task: null | {task_id:string,version:number,project_id:string} }
        requireFact(!task || task.project_id === p.project)
        key.push(task?.task_id,task?.version)
        break
      }
      case 'heartbeat': break
      default: requireFact(false)
    }
    const fingerprint = JSON.stringify(key)
    if (seen.has(f.receipt)) {
      requireFact(seen.get(f.receipt) === fingerprint)
      continue
    }
    requireFact(!reserved.has(f.receipt))
    reserved.add(f.receipt)
    if (f.kind === 'verified') {
      requireFact(!reserved.has(f.evidence))
      reserved.add(f.evidence)
    }
    seen.set(f.receipt,fingerprint)
    groups.get(f.admission)!.push(f)
  }

  return {
    schema: 'first_result.v1', authority: 'none', can_execute: false,
    results: plans.map(p => {
      // Start dependency intervals before simultaneous queue observations.
      const events = groups.get(p.admission)!.sort((a,b) =>
        a.at-b.at || Number(b.kind === 'dependency')-Number(a.kind === 'dependency'))
      const first = events.find(f => f.kind === 'verified')
      const end = first?.at ?? p.cutoff
      const complete = p.coverage === 'complete'
      let wait = 0, until = p.admittedAt, idle = 0, duringWait = 0
      let repeated = 0, previousEmpty = false, lastCheck = -1, lastEmpty = false
      for (const f of events) {
        if (f.at >= end) break
        if (f.kind === 'dependency') {
          const stop = Math.min(f.clearedAt ?? end,end)
          wait += Math.max(0,stop-Math.max(until,f.at))
          until = Math.max(until,stop)
          previousEmpty = false
        }
        if (f.kind !== 'return') continue
        const empty = (f.response as {task:unknown}).task === null
        if (lastCheck === f.at) {
          requireFact(lastEmpty === empty)
          continue
        }
        lastCheck = f.at
        lastEmpty = empty
        if (f.at < until) { duringWait++; continue }
        if (empty) { idle++; if (previousEmpty) repeated++ }
        previousEmpty = empty
      }
      return {
        target: p.target, coverage: p.coverage,
        status: !complete ? 'unknown' : first ? 'verified' : 'censored',
        firstVerifiedMs: complete && first ? end-p.admittedAt : null,
        observedMs: complete ? end-p.admittedAt : null,
        dependencyMs: complete ? wait : null,
        outsideDependencyMs: complete ? end-p.admittedAt-wait : null,
        emptyReturns: complete ? idle : null,
        repeatedEmptyReturns: complete ? repeated : null,
        checksDuringDependency: complete ? duringWait : null
      }
    })
  }
}
