import { exits, Failure } from './failure.ts'
import type { Event, Page } from './responses.ts'

export interface ActorActivity {
  actor_id:string; event_count:number; entity_count:number
  kinds:{kind:string; event_count:number}[]
  /** Last event in this read's delivered order, not a liveness assertion. */
  last_event:Event
}
export interface ActivitySummary {
  coverage:'returned_events_only'; acknowledged:false
  event_count:number; actor_count:number; entity_count:number
  actors:ActorActivity[]; cursor:string; has_more:boolean
}
const order = (a:string, b:string) => a < b ? -1 : a > b ? 1 : 0

/** Summarize only the authorized pages already returned by changes. No state or authority inference. */
export function summarizeActivity(page:Page):ActivitySummary {
  const seen = new Set<string>()
  const entities = new Set<string>()
  const actors = new Map<string,{count:number; entities:Set<string>; kinds:Map<string,number>; last:Event}>()
  for (const event of page.events) {
    if (seen.has(event.event_id)) throw new Failure('invalid_response',
      'The service repeated an event in this activity read. Do not rely on these counts.', exits.internal)
    seen.add(event.event_id)
    entities.add(event.entity_id)
    // Select only the validated event fields; do not reflect unrelated response data.
    const last:Event = { event_id:event.event_id, kind:event.kind, recorded_at:event.recorded_at,
      actor_id:event.actor_id, entity_id:event.entity_id, entity_version:event.entity_version }
    let actor = actors.get(event.actor_id)
    if (!actor) {
      actor = { count:0, entities:new Set(), kinds:new Map(), last }
      actors.set(event.actor_id, actor)
    }
    actor.count++
    actor.entities.add(event.entity_id)
    actor.kinds.set(event.kind, (actor.kinds.get(event.kind) ?? 0) + 1)
    actor.last = last
  }
  return { coverage:'returned_events_only', acknowledged:false, event_count:seen.size,
    actor_count:actors.size, entity_count:entities.size,
    actors:[...actors].sort(([a],[b]) => order(a,b)).map(([actor_id, actor]) => ({
      actor_id, event_count:actor.count, entity_count:actor.entities.size,
      kinds:[...actor.kinds].sort(([a],[b]) => order(a,b)).map(([kind,event_count]) => ({kind,event_count})),
      last_event:actor.last
    })), cursor:page.cursor, has_more:page.has_more }
}
