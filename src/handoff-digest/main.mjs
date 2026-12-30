import { isBrief, isReadyTask, isTask } from '../cli/responses.ts'
import { identifier } from '../cli/operations.ts'

const check = ok => { if (!ok) throw new Error() }
const instant = value => {
  const [seconds,fraction=''] = value.slice(0,-1).split('.')
  return seconds + fraction.padEnd(9,'0')
}
const handoff = n => n.kind === 'offer' && n.summary ===
  `handoff ${n.notice_id} (access receipt required to accept)`
const held = b => b.coverage !== 'current' || b.must_fetch.length ||
  b.notices.some(n => n.kind === 'stop' || n.kind === 'conflict')

function digest(records,project) {
  const tasks = new Map()
  // A later primary can supersede a saved blocker even if the final brief is empty.
  const observe = task => {
    check(task.project_id === project)
    const prior = tasks.get(task.task_id)
    if (prior) check(task.version >= prior.version && instant(task.updated_at) >= instant(prior.updated_at) &&
      (task.version !== prior.version || (task.state === prior.state && task.updated_at === prior.updated_at &&
        task.next_actor_id === prior.next_actor_id && task.next_check_at === prior.next_check_at)))
    tasks.set(task.task_id,task)
  }
  let latest, repeats = new Map()
  for (const {schema,command,ok,data} of records) {
    check(schema === 'agent-commons-cli/1' && ok === true)
    if (command === 'task') {
      check(isTask(data))
      observe(data)
      continue
    }
    check(command === 'brief' && isBrief(data) && data.notices.length <= 100)
    if (latest) check(data.actor_id === latest.actor_id && instant(data.as_of) > instant(latest.as_of))
    if (data.primary) check(data.primary.project_id === project)
    if (!held(data)) {
      const t = data.primary
      if (t) {
        check(instant(t.updated_at) <= instant(data.as_of))
        observe(t)
      }
      if (t?.state === 'active') {
        check(data.can_execute && t.active_fence !== null && t.lease_expires_at !== null &&
          instant(t.lease_expires_at) > instant(data.as_of))
      } else check(!data.can_execute && isReadyTask({task:t}))
    }
    const current = new Map()
    if (!held(data)) for (const n of data.notices.filter(handoff)) {
      check(!current.has(n.notice_id))
      const last = repeats.get(n.notice_id)
      const unchanged = last && last.task === n.reference_id && last.at === n.at
      current.set(n.notice_id,{task:n.reference_id,at:n.at,count:unchanged ? last.count+1 : 1})
    }
    repeats = current
    latest = data
  }
  check(records.at(-1)?.command === 'brief')
  const lines = [`Offline reads · ${latest.actor_id} · ${latest.as_of}`,
    'No claim, acceptance or editing authority. Recheck live records before acting.']
  if (held(latest)) {
    for (const n of latest.notices) if (['stop','conflict'].includes(n.kind)) lines.push(`${n.kind} · ${n.reference_id}`)
    if (latest.must_fetch.length) lines.push('Required sources · ' + latest.must_fetch.join(', '))
    return [...lines,'Hold. Resolve restrictions and refresh the brief.']
  }
  const primary = latest.primary
  for (const t of tasks.values()) {
    check(instant(t.updated_at) <= instant(latest.as_of))
    if (t.task_id === primary?.task_id) continue
    const label = {blocked:'Blocked · confirm resolution with the contact',
      in_review:'Review pending · check the submitted revision',
      awaiting_verification:'Verification pending · check current evidence'}[t.state]
    if (label) lines.push(`Saved ${t.task_id} v${t.version} · ${label} · ${t.next_actor_id ?? 'unassigned'} · check ${t.next_check_at ?? 'unscheduled'}`)
  }
  const pending = new Set()
  for (const n of latest.notices) {
    if (!['offer','review'].includes(n.kind)) continue
    pending.add(n.reference_id)
    if (handoff(n)) {
      const {count} = repeats.get(n.notice_id)
      lines.push(`Handoff ${n.notice_id} · ${n.reference_id} · unchanged in ${count} consecutive brief(s). Check bundle access and the required receipt.`)
    } else {
      lines.push(`${n.kind} notice ${n.notice_id} · ${n.reference_id} · confirm current status.`)
    }
  }
  if (!primary) {
    lines.push('No ready candidate in the final brief. Refresh before selecting work.')
  } else if (primary.state === 'active') {
    lines.push('Active task recorded. Check the existing assignment before selecting other work.')
  } else {
    lines.push(pending.has(primary.task_id)
      ? 'Hold the candidate. Check the matching offer or review first.'
      : `Ready candidate in the final brief · ${primary.task_id} v${primary.version}. Confirm current eligibility before claiming.`)
  }
  return lines
}

try {
  const project = process.argv[2]
  check(process.argv.length === 3 && identifier.test(project) && !process.stdin.isTTY)
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    check(size <= 1024*1024)
    chunks.push(chunk)
  }
  const input = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).trim().split(/\r?\n/)
  check(input.length <= 128)
  process.stdout.write(digest(input.map(line => JSON.parse(line)),project).join('\n')+'\n')
} catch {
  process.stderr.write('Hold. Supply a project ID and ordered, same-scope CLI JSON lines ending in a current brief.\n')
  process.exitCode = 2
}
