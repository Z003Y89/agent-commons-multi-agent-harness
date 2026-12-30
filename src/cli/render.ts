import type { Brief, Checkpoint, Health, Page, Receipt, Task } from './responses.ts'
import type { ActivitySummary } from './activity.ts'

const escape = (character:string) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')
const invisible = '\\u007f-\\u009f\\u061c\\u200e\\u200f\\u2028-\\u202e\\u2066-\\u2069'
const unsafeText = new RegExp(`[\\u0000-\\u001f${invisible}]`, 'g')
const unsafeJson = new RegExp(`[${invisible}]`, 'g')

/** Make server text safe for one terminal line. */
export const plain = (value:unknown) => String(value).replace(unsafeText, escape)
/** JSON.stringify escapes only C0 controls. The remaining matches can occur only inside strings. */
export const json = (value:unknown) => JSON.stringify(value).replace(unsafeJson, escape)

function taskLines(task:Task) {
  return [
    `${task.task_id} v${task.version} ${task.state}: ${plain(task.title)}`,
    `  Next: ${plain(task.next_action)}`,
    `  Next actor: ${task.next_actor_id ?? 'none'}. Next check: ${task.next_check_at ?? 'none'}.`,
    `  Missing: ${task.missing.join(', ') || 'none'}`,
    task.active_fence === null ? '  This session has no editing authority for this task.'
      : `  This session holds fence ${task.active_fence} until ${task.lease_expires_at}.`
  ]
}
const views:Record<string,(value:any)=>string[]> = {
  status:({ health, ready }:{ health:Health|null; ready:Health|null }) => [
    `Health: ${health ? `${health.status}, version ${plain(health.version)}` : 'unavailable'}`,
    `Readiness: ${ready ? `${ready.status}, version ${plain(ready.version)}` : 'not ready'}`
  ],
  ready:(ready:Health) => [`Service ready, version ${plain(ready.version)}`],
  task:taskLines,
  checkpoint:(saved:Checkpoint) => [
    `${saved.task_id} v${saved.version} checkpoint ${saved.checkpoint_id}`,
    `  Progress: ${plain(saved.progress ?? 'none')}`,
    `  Next: ${plain(saved.next_action)}`,
    `  Artifact: ${saved.artifact_id ?? 'none'}`
  ],
  'next-ready':({ task }:{ task:Task|null }) => task
    ? [...taskLines(task), 'Not claimed. Reading a ready task reserves nothing.'] : ['No ready task.'],
  brief:(brief:Brief) => [
    ...brief.notices.filter(n => n.kind === 'stop').map(n => `STOP: ${plain(n.summary)} (${n.reference_id})`),
    `${brief.actor_id} as of ${brief.as_of}: ` +
      (brief.can_execute ? 'live editing authority for the task below.' : 'no editing authority. Do not edit.'),
    ...brief.coverage === 'current' ? [] : [`Coverage is ${brief.coverage}. Fetch the sources before relying on this brief.`],
    ...brief.primary ? taskLines(brief.primary) : ['No primary task.'],
    ...brief.notices.filter(n => n.kind !== 'stop').map(n => `${n.kind}: ${plain(n.summary)} (${n.reference_id}, ${n.at})`),
    ...brief.must_fetch.length ? ['Must fetch: ' + brief.must_fetch.join(', ')] : [],
    `Cursor: ${plain(brief.cursor)}`
  ],
  changes:(page:Page) => [
    ...page.events.map(e => `${e.recorded_at} ${plain(e.kind)} ${e.entity_id} v${e.entity_version} by ${e.actor_id}`),
    `${page.events.length} event(s). ${page.has_more ? 'More remain.' : 'No more events.'} Not acknowledged.`,
    `Cursor: ${plain(page.cursor)}`
  ],
  activity:(summary:ActivitySummary) => [
    `${summary.event_count} event(s), ${summary.actor_count} observed actor(s), ${summary.entity_count} distinct entity(s) in returned pages.`,
    ...summary.actors.flatMap(actor => [
      `${actor.actor_id}: ${actor.event_count} event(s), ${actor.entity_count} distinct entity(s)`,
      `  Kinds: ${actor.kinds.map(k => `${plain(k.kind)}: ${k.event_count}`).join(', ')}`,
      `  Last delivered: ${actor.last_event.recorded_at} ${plain(actor.last_event.kind)} ${actor.last_event.entity_id} v${actor.last_event.entity_version}`
    ]),
    summary.has_more ? 'More events remain; continue from this cursor.' : 'No more events in this read.',
    'Returned events only. An absent actor is not necessarily idle. Counts do not establish productivity, current authority or completion. Not acknowledged.',
    `Cursor: ${plain(summary.cursor)}`
  ],
  ack:() => ['Cursor acknowledged.'],
  command:(receipt:Receipt) => [
    `Recorded ${receipt.event_id}: ${receipt.task_id} v${receipt.version} ${receipt.state}`,
    `  Reference: ${receipt.reference_id ?? 'none'}. Missing: ${receipt.missing.join(', ') || 'none'}.`,
    'This receipt is historical. Read the task for its current version, fence and authority.'
  ],
  'new-key':(value:{ key:string }) => [value.key]
}
export const human = (command:string, value:unknown) => views[command](value).join('\n')
