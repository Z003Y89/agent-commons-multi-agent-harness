import { createServer, type IncomingMessage } from 'node:http'
import metadata from '../../package.json' with { type: 'json' }
import { ready } from '../storage/readiness.ts'
import type { Pool } from 'pg'
import { transact } from '../storage/session.ts'
import { next, task, taskCounter, view } from '../storage/tasks.ts'
import { ack, command, decode, id, identifier, Problem, requireThat, valid } from './contract.ts'
import { enroll, enrollmentRequest, identity, type Enrollment } from './enrollment.ts'
import { startup, type StartupAuthority } from './startup.ts'
import { contacts } from './contacts.ts'
import { readEvents } from './events.ts'
import { execute } from './commands.ts'
import { acknowledge, brief, changes } from './reads.ts'

export const version=metadata.version

function header(req:IncomingMessage,name:string) {
  const values=req.headersDistinct[name]
  valid(!values || values.length===1)
  return values?.[0]??''
}
async function body(req:IncomingMessage) {
  const chunks:Buffer[]=[]
  let size=0
  requireThat(Number(req.headers['content-length']??0)<=65536,413,'invalid_request')
  valid(/^application\/json(?:;\s*charset=utf-8)?$/i.test(header(req,'content-type')) && !req.headers['content-encoding'])
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length
    requireThat(size<=65536,413,'invalid_request')
    chunks.push(chunk)
  }
  return decode(Buffer.concat(chunks))
}

// offline also needs migration 011. Without it, both workers must be present.
export interface CoordinationOptions { contacts?:true; events?:true; offline?:true }
async function route(db:Pool,req:IncomingMessage,enrollment?:Enrollment,observations?:StartupAuthority,
  options?:CoordinationOptions) {
  const path=req.url??''
  if (req.method==='GET' && (path==='/health' || path==='/ready')) {
    if (path==='/ready') requireThat(await ready(db),503,'unavailable')
    return {status:path==='/ready'?'ready':'ok',version}
  }
  if (path==='/v1/enrollments') {
    requireThat(req.method==='POST' && enrollment,404,'not_found')
    const host=/^Bearer ([a-zA-Z0-9._~-]{16,512})$/.exec(header(req,'authorization'))?.[1]
    requireThat(host,401,'unauthenticated')
    return enroll(enrollment,host,enrollmentRequest(await body(req)))
  }
  const match=/^\/v1\/workspaces\/([^/?]+)\/(tasks\/([^/?]+)(?:\/checkpoint)?|identity|startup|commands|next-ready|brief|changes|acknowledgments|events(?:\/critical)?|contacts\/(?:me|resolve|messages|received|inbox))(?:\?([^#]*))?$/.exec(path)
  requireThat(match && identifier.test(match[1]),404,'not_found')
  const [,workspace,endpoint,taskId,query]=match
  const contact=endpoint.startsWith('contacts/')?endpoint.slice(9):null
  const events=endpoint==='events' || endpoint==='events/critical'
  if (contact || events) {
    requireThat(contact?(enrollment && options?.contacts===true):options?.events===true,404,'not_found')
    const get=events || contact==='inbox' || (contact==='me' && req.method==='GET')
    requireThat(req.method===(get?'GET':'POST'),404,'not_found')
    valid(!contact || query===undefined)
    const token=/^Bearer ([a-zA-Z0-9._~-]{16,512})$/.exec(header(req,'authorization'))?.[1]
    requireThat(token,401,'unauthenticated')
    const input=get?undefined:await body(req)
    return transact(db,workspace,token,true,async s=>{
      requireThat(header(req,'x-consumer-id')===s.consumer_id,403,'forbidden')
      s.offline=options?.offline===true
      if (contact) return contacts(s,contact,input,header(req,'idempotency-key'))
      return readEvents(s,query??'',endpoint==='events/critical')
    })
  }
  requireThat(endpoint!=='startup' || (enrollment && observations),404,'not_found')
  const post=endpoint==='commands' || endpoint==='acknowledgments' || endpoint==='startup'
  requireThat(req.method===(post?'POST':'GET'),404,'not_found')
  const bearer=/^Bearer ([a-zA-Z0-9._~-]{16,512})$/.exec(header(req,'authorization'))?.[1]
  requireThat(bearer,401,'unauthenticated')
  valid(!query || endpoint==='changes')
  const payload=post?await body(req):null
  return transact(db,workspace,bearer,post,async s=>{
    if (endpoint==='startup') {
      requireThat(header(req,'x-consumer-id')===s.consumer_id,403,'forbidden')
      return startup(s,payload,header(req,'idempotency-key'),observations!)
    }
    if (endpoint==='identity') {
      requireThat(enrollment,404,'not_found')
      if (req.headersDistinct['x-consumer-id']) {
        requireThat(header(req,'x-consumer-id')===s.consumer_id,403,'forbidden')
      }
      return identity(s)
    }
    if (endpoint==='commands') {
      const key=header(req,'idempotency-key')
      valid(/^[a-zA-Z0-9_-]{16,128}$/.test(key))
      const request=command(payload)
      requireThat(request.operation!=='settle_expired' || enrollment,404,'not_found')
      return execute(s,request,key)
    }
    if (taskId) {
      valid(identifier.test(taskId))
      const record=await task(s,taskId)
      if (endpoint.endsWith('/checkpoint')) {
        requireThat(record.checkpoint_id,404,'not_found')
        return {task_id:taskId,version:taskCounter(record.version),checkpoint_id:record.checkpoint_id,
          progress:record.progress,artifact_id:record.artifact_id,next_action:record.next_action}
      }
      return view(s,record)
    }
    if (endpoint==='next-ready') {
      const ready=await next(s)
      return {task:ready?view(s,ready):null}
    }
    const consumer=header(req,'x-consumer-id')
    valid(identifier.test(consumer))
    requireThat(consumer===s.consumer_id,403,'forbidden')
    if (endpoint==='brief') return brief(s)
    if (endpoint==='acknowledgments') {
      valid(ack(payload))
      return acknowledge(s,(payload as {cursor:string}).cursor)
    }
    const params=new URLSearchParams(query)
    const after=params.get('after')
    const limit=params.get('limit')??'50'
    valid(after && after.length<=2048 && /^[1-9]\d{0,2}$/.test(limit) && Number(limit)<=200)
    valid(params.size===(params.has('limit')?2:1))
    return changes(s,after,Number(limit))
  })
}
export function createApi(db:Pool,enrollment?:Enrollment,observations?:StartupAuthority,
  options?:CoordinationOptions) {
  return createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    res.setHeader('content-type','application/json')
    res.setHeader('cache-control','no-store')
    res.setHeader('x-agent-commons-contract','core-mvp-1')
    try {
      const result=await route(db,req,enrollment,observations,options)
      if (result===null) res.writeHead(204).end()
      else res.end(JSON.stringify(result))
    } catch (error) {
      const pgCode=(error as {code?:string})?.code
      const problem=error instanceof Problem?error:pgCode==='23505'?
        new Problem(409,'capacity_conflict'):new Problem(503,'unavailable')
      if (problem.status===503) res.setHeader('retry-after','1')
      if (problem.status===429) res.setHeader('retry-after','60')
      if (!req.complete) res.setHeader('connection','close')
      res.writeHead(problem.status).end(JSON.stringify({
        code:problem.message,message:problem.message,trace_id:id(),current_version:problem.current_version
      }))
    }
  })
}

