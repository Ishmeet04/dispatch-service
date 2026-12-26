// Process entry for the HTTP API: build dependencies, listen, shut down cleanly.
import { loadConfig } from './config.js'
import { createPool } from './db.js'
import { createRedis } from './redis.js'
import { createApp } from './app.js'
import { createTracker } from './tracking.js'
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
const tracker = createTracker({ redis, config }) // one Pub/Sub subscriber for every stream
const app = createApp({ config, pool, redis, tracker })

const server = app.listen(config.port, '0.0.0.0', () => {
  log.info('api listening', { port: config.port, evalFixture: config.evalEnabled })
})
server.on('error', err => {
  log.error('api failed to listen', errorFields(err))
  process.exit(1)
})

// SIGTERM (deploys) and Ctrl+C: stop accepting, let in-flight requests finish,
// then close the pools. A timer forces exit if something hangs.
let closing = false
async function shutdown(signal) {
  if (closing) return
  closing = true
  log.info('api shutting down', { signal })
  setTimeout(() => process.exit(1), 10_000).unref()
  await tracker.close() // end open tracking streams first: they would keep server.close() waiting
  await new Promise(resolve => {
    server.close(resolve)
    server.closeIdleConnections()
  })
  await Promise.allSettled([pool.end(), redis.quit()])
  process.exit(0)
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', err => log.error('unhandled rejection', errorFields(err)))
