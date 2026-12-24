// Test harness: the REAL app on an ephemeral port, backed by a throwaway PostgreSQL schema
// and a random Redis key prefix, so tests never touch development data and can run in parallel.
import { randomUUID, randomBytes, createHmac } from 'node:crypto'
import { once } from 'node:events'
import pg from 'pg'
import { loadConfig } from '../src/config.js'
import { migrate } from '../src/migrate.js'
import { createRedis } from '../src/redis.js'
import { createApp } from '../src/app.js'

// Server logs are silent in tests (expected 401s and injected failures would look alarming).
// Run `LOG_LEVEL=info npm test` to see them.
process.env.LOG_LEVEL ??= 'silent'

export function localUrl(name) {
  const url = process.env[name]
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
    throw new Error(`Tests need a local ${name} (see .env.example)`)
  }
  return url
}

export async function startApp(env = {}) {
  const databaseUrl = localUrl('DATABASE_URL')
  localUrl('REDIS_URL')
  const schema = 'test_' + randomUUID().replaceAll('-', '')
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 })
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 20, options: `-c search_path=${schema}` })
  await migrate(pool)

  const config = loadConfig({
    ...process.env,
    JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString('hex'),
    ENABLE_EVAL: 'true',
    REDIS_PREFIX: 'test-' + randomUUID().slice(0, 8),
    ...env,
  })
  const redis = createRedis(config.redisUrl)
  const app = createApp({ config, pool, redis })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')

  return {
    base: `http://127.0.0.1:${server.address().port}`,
    config,
    pool,
    redis,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      let cursor = '0'
      do { // delete only this run's keys
        const [next, keys] = await redis.scan(cursor, 'MATCH', config.ns + '*', 'COUNT', 500)
        cursor = next
        if (keys.length) await redis.del(...keys)
      } while (cursor !== '0')
      await redis.quit()
      await pool.end()
      await admin.query(`DROP SCHEMA ${schema} CASCADE`)
      await admin.end()
    },
  }
}

// fetch wrapper: always returns { status, headers, body } with the JSON body parsed.
export function http(base) {
  return async function call(method, path, { token, body, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined }
  }
}

// ---------------------------------------------------------------- payments

// Signs a webhook body the way the mock provider does: v1 = HMAC-SHA256(secret, "<t>.<raw body>").
export function signature(secret, raw, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`
}

export function paymentEvent(orderId, amount, id = 'evt_' + randomUUID()) {
  return JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } })
}

// POSTs raw bytes to the webhook. Pass headers to control (or omit) the signature.
export async function deliver(base, raw, headers = {}) {
  const res = await fetch(base + '/api/payments/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : undefined }
}

// A correctly signed payment.succeeded event for one order.
export function pay(app, orderId, amount) {
  const raw = paymentEvent(orderId, amount)
  return deliver(app.base, raw, { 'X-Signature': signature(app.config.webhookSecret, raw) })
}
