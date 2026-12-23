// PostgreSQL access: one pool per process, and a transaction helper that keeps every
// statement of a transaction on the SAME checked-out client (a transaction belongs to
// one session; pool.query could run each statement on a different connection).
import pg from 'pg'
import { setTimeout as sleep } from 'node:timers/promises'
import { log } from './log.js'

export function createPool(config, extra = {}) {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    connectionTimeoutMillis: 5_000, // fail fast instead of queueing forever
    idleTimeoutMillis: 30_000,
    statement_timeout: 10_000, // a stuck query cannot hold a request open
    idle_in_transaction_session_timeout: 15_000, // a leaked transaction cannot hold locks
    application_name: 'tomato-live',
    ...extra,
  })
  pool.on('error', err => log.error('idle PostgreSQL client error', { code: err.code }))
  return pool
}

// Deadlock (40P01) and serialization failure (40001) are safe to retry: PostgreSQL already
// rolled the whole transaction back. Business conflicts (HttpError) are never retried, so
// `work` must keep side effects (Redis, BullMQ, HTTP) outside the transaction.
const RETRYABLE = new Set(['40P01', '40001'])

export async function tx(pool, work, { attempts = 4 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runOnce(pool, work)
    } catch (err) {
      if (attempt >= attempts || !RETRYABLE.has(err?.code)) throw err
      await sleep(Math.random() * 20 * 2 ** attempt) // bounded jitter: up to 40, 80, 160 ms
    }
  }
}

async function runOnce(pool, work) {
  const client = await pool.connect()
  let discard = false
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    // A thrown error rolls back. If ROLLBACK itself fails, the connection is in an
    // unknown state, so destroy it instead of returning it to the pool.
    try { await client.query('ROLLBACK') } catch { discard = true }
    throw err
  } finally {
    client.release(discard)
  }
}
