import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { Pool } from 'pg'
import { ready } from '../storage/readiness.ts'
import { createApi, version } from './server.ts'

function port(value:string|undefined,allowZero=false) {
  if (!value || !/^\d{1,5}$/.test(value) || Number(value)>65535 || (!allowZero && !Number(value))) {
    throw new Error('Invalid port')
  }
  return Number(value)
}

async function start() {
  const env=process.env
  const host=env.AC_HOST??'127.0.0.1'
  const apiPort=port(env.AC_PORT??'8080',true)
  const pgHost=env.PGHOST
  const local=pgHost?.startsWith('/') || pgHost==='127.0.0.1' || pgHost==='::1' || pgHost==='localhost'
  if (!['127.0.0.1','::1','0.0.0.0'].includes(host) || !pgHost || env.PGUSER!=='ac_api' ||
    !env.PGDATABASE || env.PGPASSWORD || env.PGOPTIONS || env.PGSERVICE ||
    (!local && (pgHost!==env.AC_PG_PRIVATE_HOST || !env.PGPASSWORD_FILE))) {
    throw new Error('Invalid configuration')
  }
  const password=env.PGPASSWORD_FILE ? readFileSync(env.PGPASSWORD_FILE,'utf8').replace(/\r?\n$/,'') : undefined
  if (env.PGPASSWORD_FILE && !password) throw new Error('Invalid password file')
  const db=new Pool({
    host:pgHost,port:port(env.PGPORT),user:'ac_api',database:env.PGDATABASE,password,
    ssl:env.AC_PG_CA_FILE?{ca:readFileSync(env.AC_PG_CA_FILE,'utf8'),rejectUnauthorized:true}:false,
    max:6,connectionTimeoutMillis:3000,statement_timeout:5000,application_name:'agent-commons'
  })
  db.on('error',()=>console.error('Database connection unavailable'))
  try {
    if (!await ready(db)) throw new Error('Database incompatible')
    const server=createApi(db)
    server.listen(apiPort,host)
    await once(server,'listening')
    const address=server.address()
    if (address && typeof address!=='string') console.log(JSON.stringify({version,host,port:address.port}))
    const shutdown=()=>{
      server.close(()=>{ void db.end() })
      setTimeout(()=>server.closeAllConnections(),10000).unref()
    }
    process.once('SIGINT',shutdown)
    process.once('SIGTERM',shutdown)
  } catch (error) {
    await db.end()
    throw error
  }
}

if (process.argv[2]==='--version') console.log(version)
else if (process.argv.length!==2 || process.versions.node.split('.')[0]!=='24') {
  console.error('Use Node 24 and npm start or npm start -- --version')
  process.exitCode=1
} else {
  start().catch(()=>{
    console.error('Agent Commons could not start. Check bind address, database configuration, migrations and runtime role.')
    process.exitCode=1
  })
}
