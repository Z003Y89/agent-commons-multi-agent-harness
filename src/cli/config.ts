import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { check } from './failure.ts'
import { identifier } from './operations.ts'

export type Env = Record<string,string|undefined>

/** Refuse Node settings which weaken TLS or print request headers. */
export function checkRuntime(env:Env) {
  check(env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'NODE_TLS_REJECT_UNAUTHORIZED=0 is refused. Use NODE_EXTRA_CA_CERTS for a private CA')
  check(!env.NODE_DEBUG && !env.NODE_DEBUG_NATIVE, 'NODE_DEBUG and NODE_DEBUG_NATIVE are refused because they can print credentials')
}

export function apiUrl(env:Env) {
  const raw = env.AC_API_URL || 'http://127.0.0.1:8080'
  check(URL.canParse(raw), 'AC_API_URL must be an absolute URL')
  const url = new URL(raw)
  check(!url.username && !url.password, 'AC_API_URL must not contain credentials')
  check(url.pathname === '/' && !/[?#]/.test(raw), 'AC_API_URL must be an origin with no path, query or fragment')
  // Names, including localhost, depend on resolver configuration. Only literal addresses prove loopback.
  check(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname),
    'AC_API_URL must use https, or http with the literal address 127.0.0.1 or [::1]')
  return url
}

export function scoped(env:Env, name:'AC_WORKSPACE_ID'|'AC_CONSUMER_ID') {
  const value = env[name]
  check(value && identifier.test(value), `${name} must be set to a valid identifier`)
  return value
}

function readPrivate(path:string) {
  check(isAbsolute(path), 'AC_TOKEN_FILE must be an absolute path')
  check(process.getuid && constants.O_NOFOLLOW, 'AC_TOKEN_FILE cannot be checked on this platform. Use AC_TOKEN')
  let file:number|undefined
  try {
    // Check the opened file rather than its path, which could change in between.
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch { check(false, 'AC_TOKEN_FILE cannot be opened, or is a symbolic link') }
  try {
    const info = fstatSync(file)
    check(info.isFile() && info.size <= 1024, 'AC_TOKEN_FILE must be a small regular file')
    check(info.uid === process.getuid() && (info.mode & 0o077) === 0, 'AC_TOKEN_FILE must belong to you with mode 0600 or stricter')
    return readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  } finally { closeSync(file) }
}

export function bearer(env:Env) {
  check(!!env.AC_TOKEN !== !!env.AC_TOKEN_FILE, 'Set exactly one of AC_TOKEN_FILE and AC_TOKEN')
  const token = env.AC_TOKEN || readPrivate(env.AC_TOKEN_FILE!)
  check(/^[a-zA-Z0-9._~-]{16,512}$/.test(token), 'The configured bearer token is malformed')
  return token
}
