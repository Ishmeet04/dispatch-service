// Local-only smoke test. Uses a unique queue and isolated keys, never FLUSHDB.
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import pg from 'pg'
import Redis from 'ioredis'
import { Queue, Worker } from 'bullmq'
import { ping, candidates } from '../examples/geo.js'

const { DATABASE_URL, REDIS_URL } = process.env
for (const u of [DATABASE_URL, REDIS_URL]) {
  if (!u || !['localhost','127.0.0.1','[::1]'].includes(new URL(u).hostname))
    throw new Error('Use a local .env as shown in the guide')
}
const pool = new pg.Pool({connectionString:DATABASE_URL,connectionTimeoutMillis:3000})
const ns = 'lab-' + randomUUID()
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest:1 })
const subscriber = redis.duplicate()
let background, queue, worker
const report = e => console.error(e.code ?? e.message)
for (const c of [pool, redis, subscriber]) c.on('error', report)
try {
  const {rows:[row]} = await pool.query('SHOW server_version')
  console.log('PASS PostgreSQL',row.server_version)
  assert.equal(await redis.ping(),'PONG')
  const messages = []
  subscriber.on('message', (_,id) => messages.push(id))
  await subscriber.subscribe(ns + '.gps')
  const point = { lat:30.64, lng:76.73 }
  await ping(redis,'far',{ ...point, lat:30.65 },ns)
  await ping(redis,'near',{ ...point, lat:30.641 },ns)
  assert.deepEqual((await candidates(pool,redis,point,ns)).map(r=>r.id),['near','far'])
  await redis.del(ns+':live:near')
  assert.deepEqual((await candidates(pool,redis,point,ns)).map(r=>r.id),['far'])
  for (let i=0;i<20 && messages.length<2;i++) await sleep(50)
  assert.deepEqual(messages,['far','near'])
  console.log('PASS Redis GEO, offline filtering and two Pub/Sub notifications')
  background = new Redis(REDIS_URL, { maxRetriesPerRequest:null })
  background.on('error',report)
  queue = new Queue(ns, {connection:redis})
  worker = new Worker(ns, async job => job.data.number + 1, {connection:background})
  worker.on('error',report)
  const job = await queue.add('probe',{number:41},{delay:200,jobId:'probe-1'})
  for (let i=0;i<100;i++) {
    if (await job.getState()==='completed') break
    await sleep(50)
  }
  assert.equal((await queue.getJob(job.id))?.returnvalue,42,'Delayed job did not complete')
  console.log('PASS BullMQ delayed job returned 42')
} finally {
  if (worker) await worker.close(true).catch(report)
  if (queue) {
    await queue.obliterate({force:true}).catch(report) // only this run's random queue
    await queue.close().catch(report)
  }
  if (redis.status==='ready') await redis.del(ns+':geo',ns+':live:near',ns+':live:far').catch(report)
  subscriber.disconnect()
  background?.disconnect()
  redis.disconnect()
  await pool.end()
}
