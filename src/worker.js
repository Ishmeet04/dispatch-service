// Process entry for background work: the outbox relay and the BullMQ dispatch worker.
// Run it beside the API with `npm run worker`: same commit, same database, same Redis.
// Only the API needs a public address; this process makes outbound connections only.
import { loadConfig } from './config.js'
import { createPool } from './db.js'
import { createRedis } from './redis.js'
import { startJobs } from './jobs.js'
import { log, errorFields } from './log.js'

let config
try {
  config = loadConfig()
} catch (err) {
  console.error(err.message)
  process.exit(1)
}

const pool = createPool(config)
const redis = createRedis(config.redisUrl)
const jobs = startJobs({ config, pool, redis }, { concurrency: config.workerConcurrency })
log.info('worker started', { concurrency: config.workerConcurrency })

// SIGTERM (deploys) and Ctrl+C: stop claiming, let running jobs finish, then close the
// pools. A timer forces exit if something hangs. Unfinished work is safe: its task row stays
// in PostgreSQL and the next worker claims it when the lease runs out.
let closing = false
async function shutdown(signal) {
  if (closing) return
  closing = true
  log.info('worker shutting down', { signal })
  setTimeout(() => process.exit(1), 15_000).unref()
  await jobs.close()
  await Promise.allSettled([pool.end(), redis.quit()])
  process.exit(0)
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', err => log.error('unhandled rejection', errorFields(err)))
