// ioredis connections. Each role gets its own connection: commands, the Pub/Sub
// subscriber (a subscribed connection cannot run other commands), and BullMQ.
import Redis from 'ioredis'
import { log } from './log.js'

export function createRedis(url, options = {}) {
  const client = new Redis(url, {
    // API commands fail fast so a request can answer 503 instead of hanging.
    // BullMQ worker connections override this with null, as BullMQ requires.
    maxRetriesPerRequest: 1,
    ...options,
  })
  client.on('error', err => log.warn('redis error', { code: err.code ?? err.name }))
  return client
}
