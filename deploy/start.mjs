import pg from 'pg'
import { createApi } from '../src/core/server.ts'
import { id } from '../src/core/contract.ts'
import { ready as coreReady } from '../src/storage/readiness.ts'
import { assertRole, assertSchema, dbConfig, listenerConfig, requireRuntime } from './config.mjs'

const log = (event) => process.stderr.write(JSON.stringify({ event, service:'agent-commons', at:new Date().toISOString() })+'\n')
let pool, server, stopping = false
async function ready() {
  if (stopping) return false
  let client
  try {
    client = await pool.connect()
    await assertRole(client,'ac_api')
    await assertSchema(client)
    return true
  } catch { return false } finally { client?.release() }
}
async function stop() {
  if (stopping) return
  stopping = true
  log('stopping')
  const hard = setTimeout(()=>{server?.closeAllConnections();process.exit(1)},15000).unref()
  try { if (server?.listening) await new Promise(resolve=>server.close(resolve)); await pool?.end() }
  finally { clearTimeout(hard) }
}
try {
  requireRuntime()
  pool = new pg.Pool(dbConfig())
  pool.on('error',()=>log('database_connection_error'))
  if (!await ready() || !await coreReady(pool)) throw new Error('database readiness gate failed')
  server = createApi(pool)
  // Preserve the actual core health/status/contract response. Add only the stricter
  // packaging ledger/role guard before the core's own readiness check.
  const handlers = server.listeners('request')
  if (handlers.length !== 1) throw new Error('unexpected core API request handler')
  server.removeListener('request',handlers[0])
  server.on('request',async(req,res)=>{
    const path=req.url
    if(stopping) {res.writeHead(503,{'cache-control':'no-store'}).end();return}
    if (path === '/ready' && req.method === 'GET' && !await ready()) {
      res.writeHead(503,{'content-type':'application/json','cache-control':'no-store','retry-after':'1','x-agent-commons-contract':'core-mvp-1'})
      res.end(JSON.stringify({code:'unavailable',message:'unavailable',trace_id:id()}));return
    }
    handlers[0].call(server,req,res)
  })
  server.maxConnections = 128
  const {host,port} = listenerConfig()
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)})
  server.on('error',()=>{log('listener_error');void stop().finally(()=>{process.exitCode=1})})
  process.once('SIGINT',()=>void stop()); process.once('SIGTERM',()=>void stop())
  log('started')
} catch { log('startup_refused'); await stop(); process.exitCode=1 }
