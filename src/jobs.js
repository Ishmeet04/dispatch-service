// Background work in one place: the outbox relay feeds a BullMQ queue, a BullMQ worker runs
// the dispatch jobs, a heartbeat tells the API a worker is alive, and a slow sweep drops
// offline riders from the GEO set. worker.js runs this as its own process; the tests start it
// in-process (twice, to race two workers on one database).
import { Queue, Worker } from 'bullmq'
import { hostname } from 'node:os'
import { match, expire } from './dispatch.js'
import { startRelay } from './relay.js'
import { sweepStale } from './geo.js'
import { heartbeatKey } from './health.js'
import { createRedis } from './redis.js'
import { log } from './log.js'

export const QUEUE = 'dispatch'
const HEARTBEAT_MS = 5_000
const HEARTBEAT_TTL_MS = 15_000 // three missed beats and /ready reports the worker missing
const SWEEP_MS = 30_000

// A job carries identifiers only. The handlers re-read state from PostgreSQL and return
// normally for a stale revision; a thrown error asks BullMQ to retry with backoff.
export function runJob(deps, job) {
  if (job.name === 'match') return match(deps, job.data)
  if (job.name === 'expire') return expire(deps, job.data)
  throw new Error(`Unknown dispatch job: ${job.name}`)
}

export function startJobs(deps, { concurrency = 8, relayEvery = 200 } = {}) {
  const { config, pool, redis } = deps
  // Separate Redis connections (workbook p. 17): the producer fails fast like API commands;
  // the worker's blocking connection must wait indefinitely, as BullMQ requires. Keys live
  // under the deployment prefix (<ns>:dispatch:...), beside the GPS keys.
  const producer = createRedis(config.redisUrl)
  const consumer = createRedis(config.redisUrl, { maxRetriesPerRequest: null })
  const queue = new Queue(QUEUE, { connection: producer, prefix: config.ns })
  const worker = new Worker(QUEUE, job => runJob(deps, job), { connection: consumer, prefix: config.ns, concurrency })
  for (const emitter of [queue, worker]) {
    emitter.on('error', err => log.warn('queue error', { code: err.code ?? err.name }))
  }
  worker.on('failed', (job, err) => log.warn('dispatch job failed', {
    job: job?.name, orderId: job?.data?.orderId, attempts: job?.attemptsMade, error: err.message,
  }))

  const relay = startRelay({ pool, queue }, { every: relayEvery })

  const started = new Date().toISOString()
  const beat = () => redis.set(heartbeatKey(config.ns),
    JSON.stringify({ pid: process.pid, host: hostname(), started, at: new Date().toISOString() }),
    'PX', HEARTBEAT_TTL_MS)
    .catch(err => log.warn('heartbeat failed', { code: err.code ?? err.name }))
  beat()
  const beating = setInterval(beat, HEARTBEAT_MS)
  const sweeping = setInterval(() => {
    sweepStale(deps).catch(err => log.warn('gps sweep failed', { code: err.code ?? err.name }))
  }, SWEEP_MS)

  return {
    queue,
    worker,
    // Stop claiming first, then let running jobs finish, then close this module's connections.
    async close() {
      clearInterval(beating)
      clearInterval(sweeping)
      await relay.stop()
      await worker.close()
      await queue.close()
      await Promise.allSettled([producer.quit(), consumer.quit()])
    },
  }
}
