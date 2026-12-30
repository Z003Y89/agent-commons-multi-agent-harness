import http, { type IncomingHttpHeaders } from 'node:http'
import https from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import { exits, Failure, type Details } from './failure.ts'
import { isProblem, type Problem } from './responses.ts'

export interface Connection { url:URL; timeoutMs:number; retries:number }
export interface Request {
  path:string
  headers?:Record<string,string>
  /** Presence of a body makes the request a write with an outcome to account for. */
  body?:string
  /** An earlier send of this request has an unknown outcome. */
  replay?:boolean
  /** The task version that a command requires. */
  expectedVersion?:number
  /** Validates the decoded body. An absent check means the response must be 204. */
  accept?:(value:any)=>boolean
  /** Health endpoints sit outside the versioned contract. */
  unversioned?:boolean
}
interface Response { status:number; headers:IncomingHttpHeaders; body:Buffer }

const contract = 'core-mvp-1'
const maxResponse = 4 * 1024 * 1024
const maxRetryAfter = 30
const transientStatus = [408, 429, 502, 503, 504]

class NetworkError extends Error {
  readonly code:string
  readonly sent:boolean
  constructor(code:string, sent:boolean) {
    super(code)
    this.code = code
    this.sent = sent
  }
}

function attempt(connection:Connection, request:Request, signal:AbortSignal):Promise<Response> {
  return new Promise((resolve, reject) => {
    const secure = connection.url.protocol === 'https:'
    const module = secure ? https : http
    let connected = false, sent = false, reason = ''
    // An own agent ignores proxy variables, so the bearer goes only to the configured origin.
    const outgoing = module.request(new URL(request.path, connection.url), {
      method:request.body === undefined ? 'GET' : 'POST',
      agent:new module.Agent({ keepAlive:false }),
      rejectUnauthorized:true
    })
    const stop = (code:string) => { reason ||= code; outgoing.destroy(new Error(code)) }
    const interrupted = () => stop('interrupted')
    const timer = setTimeout(() => stop('timeout'), connection.timeoutMs)
    signal.addEventListener('abort', interrupted, { once:true })
    const settle = () => { clearTimeout(timer); signal.removeEventListener('abort', interrupted) }
    let settled = false, answered = false
    const fail = () => {
      if (settled) return
      settled = true
      settle()
      outgoing.destroy()
      reject(new NetworkError(reason || (sent ? 'connection_lost' : 'unreachable'), sent))
    }
    outgoing.setHeader('accept', 'application/json')
    for (const [name, value] of Object.entries(request.headers ?? {})) outgoing.setHeader(name, value)
    if (request.body !== undefined) {
      outgoing.setHeader('content-type', 'application/json')
      outgoing.setHeader('content-length', Buffer.byteLength(request.body))
    }
    outgoing.once('socket', socket => {
      socket.once('connect', () => { connected = true })
      // Nothing is written before the peer is connected and, with TLS, verified.
      socket.once(secure ? 'secureConnect' : 'connect', () => { sent = true; outgoing.end(request.body) })
    })
    outgoing.on('error', (error:NodeJS.ErrnoException) => {
      if (secure && connected && !sent && error.code !== 'ECONNRESET') reason ||= 'tls_failed'
      fail()
    })
    // A protocol switch emits neither a response nor an error, and hands the open socket over.
    outgoing.once('upgrade', (_response, socket) => { socket.destroy(); reason ||= 'invalid_response'; fail() })
    outgoing.once('close', () => { if (!answered) fail() })
    outgoing.once('response', async response => {
      answered = true
      const chunks:Buffer[] = []
      let size = 0
      try {
        for await (const chunk of response) {
          size += chunk.length
          if (size > maxResponse) { reason ||= 'response_too_large'; break }
          chunks.push(chunk)
        }
        if (reason) return fail()
        settled = true
        settle()
        resolve({ status:response.statusCode!, headers:response.headers, body:Buffer.concat(chunks) })
      } catch { fail() }
    })
    if (signal.aborted) interrupted()
  })
}

function decode(response:Response):unknown {
  if (!/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '')) return undefined
  try { return JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(response.body)) } catch { return undefined }
}
function exitFor(status:number) {
  if (status === 400 || status === 413) return exits.invalid
  if (status === 401 || status === 403 || status === 404) return exits.denied
  if (status === 409 || status === 422) return exits.conflict
  if (status === 410) return exits.cursor
  if (status === 408 || status === 429 || status >= 500) return exits.retryable
  return exits.internal
}

interface Verdict { code:string; message:string; exit:number; details:Details; retry:boolean
  /** The request may have taken effect. */ ambiguous:boolean
  /** Proves that no attempt took effect, including earlier ambiguous ones. */ settles?:boolean }

const networkMessages:Record<string,string> = {
  timeout:'No complete response before the timeout', connection_lost:'The connection closed before a complete response',
  unreachable:'The service could not be reached', interrupted:'Interrupted by a signal',
  tls_failed:'The server certificate could not be verified', response_too_large:'The response exceeds the size limit',
  invalid_response:'The service switched protocols instead of answering'
}
function network(error:NetworkError):Verdict {
  const retry = ['timeout', 'connection_lost', 'unreachable'].includes(error.code)
  return { code:error.code, message:networkMessages[error.code], details:{}, retry, ambiguous:error.sent,
    exit:retry || error.code === 'interrupted' ? exits.retryable : exits.internal }
}
/** Returns the accepted value, or the reason the response is not a success. */
function judge(response:Response, request:Request):{ value:unknown } | Verdict {
  const { status, headers } = response
  const details:Details = { http_status:status }
  const versioned = request.unversioned || headers['x-agent-commons-contract'] === contract
  if (status >= 300 && status < 400) {
    return { code:'redirect_refused', message:'The service answered with a redirect, which is never followed',
      exit:exits.internal, details, retry:false, ambiguous:true }
  }
  if (status < 300) {
    if (versioned && !request.accept && status === 204) return { value:null }
    const value = decode(response)
    if (versioned && status === 200 && request.accept?.(value)) return { value }
    return { code:'invalid_response', message:versioned ? 'The response does not match the expected record'
      : 'The service does not advertise contract ' + contract, exit:exits.internal, details, retry:false, ambiguous:true }
  }
  const body = decode(response)
  const problem = versioned && isProblem(body) ? body as Problem : null
  if (problem) Object.assign(details, { trace_id:problem.trace_id, current_version:problem.current_version, missing:problem.missing })
  const wait = headers['retry-after']
  if (wait && /^\d{1,9}$/.test(wait)) details.retry_after_seconds = Number(wait)
  return {
    code:problem?.code ?? (status === 503 ? 'unavailable' : status === 429 ? 'rate_limited' : 'http_error'),
    message:problem?.message ?? 'The service answered with HTTP ' + status,
    exit:exitFor(status), details,
    retry:transientStatus.includes(status),
    // A 503 can follow a commit whose confirmation was lost. An unrecognized refusal proves nothing.
    ambiguous:status >= 500 || status === 408 || !problem && status !== 413 && status !== 429,
    // The core looks up receipts before versions, and a version which was passed never returns.
    settles:problem?.code === 'version_conflict' && status === 409 && problem.current_version! > request.expectedVersion!
  }
}

const interruption = new AbortController()
const interrupt = () => interruption.abort()
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
/** Handlers stay installed across attempts so that a repeated signal cannot end the process without a report. */
function interruptible() {
  if (!process.listeners('SIGINT').includes(interrupt)) for (const name of signals) process.on(name, interrupt)
  return interruption.signal
}
/** Restore default signal behaviour. */
export function stopIntercepting() {
  for (const name of signals) process.off(name, interrupt)
}

/** Send one logical request. Retries reuse identical bytes and headers, including the idempotency key. */
export async function call<T>(connection:Connection, request:Request):Promise<{ value:T; attempts:number }> {
  const signal = interruptible()
  let ambiguous = request.replay ?? false
  for (let attempts = 1; ; attempts++) {
    let verdict:Verdict
    try {
      const result = judge(await attempt(connection, request, signal), request)
      if ('value' in result) return { value:result.value as T, attempts }
      verdict = result
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error
      verdict = network(error)
    }
    ambiguous = !verdict.settles && (ambiguous || verdict.ambiguous)
    const wait = verdict.details.retry_after_seconds
    if (verdict.retry && attempts <= connection.retries && (wait ?? 0) <= maxRetryAfter) {
      const backoff = Math.min(250 * 2 ** (attempts - 1), 4000) * (0.5 + Math.random() / 2)
      try {
        await sleep(Math.max(backoff, (wait ?? 0) * 1000), undefined, { signal })
        continue
      } catch { verdict = network(new NetworkError('interrupted', false)) }
    }
    const write = request.body !== undefined
    const unknown = write && ambiguous
    throw new Failure(verdict.code, verdict.message, unknown ? exits.unknown : verdict.exit,
      write ? unknown ? 'unknown' : verdict.settles ? 'not_applied' : 'no_effect' : null, { ...verdict.details, attempts })
  }
}
