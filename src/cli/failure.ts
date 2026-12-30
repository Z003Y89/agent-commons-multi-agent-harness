/** Exit codes 0 and 2-6 follow docs/interfaces.md section 3. */
export const exits = { ok:0, internal:1, invalid:2, denied:3, conflict:4, retryable:5, cursor:6, unknown:7 } as const

/**
 * no_effect: this invocation changed nothing, which says nothing about earlier sends with the same key.
 * not_applied: no send with this key took effect or still can.
 */
export type Outcome = 'no_effect' | 'not_applied' | 'unknown' | null
export interface Details {
  http_status?:number; trace_id?:string; current_version?:number; missing?:string[]
  retry_after_seconds?:number; attempts?:number
}
export class Failure extends Error {
  readonly code:string
  readonly exit:number
  readonly outcome:Outcome
  readonly details:Details
  /** Results already obtained, for example liveness when readiness failed. */
  data:unknown
  constructor(code:string, message:string, exit:number, outcome:Outcome = null, details:Details = {}) {
    super(message)
    this.code = code
    this.exit = exit
    this.outcome = outcome
    this.details = details
  }
}
/** Messages describe the rule. They never repeat the rejected value, which could be a secret. */
export function check(ok:unknown, message:string):asserts ok {
  if (!ok) throw new Failure('invalid_request', message, exits.invalid)
}
