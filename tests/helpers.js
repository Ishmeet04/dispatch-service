// Test harness: the REAL app on an ephemeral port, backed by a throwaway PostgreSQL schema
// and a random Redis key prefix, so tests never touch development data and can run in parallel.
import { randomUUID, randomBytes, createHmac } from 'node:crypto'
import { once } from 'node:events'
import pg from 'pg'
import { loadConfig } from '../src/config.js'
import { migrate } from '../src/migrate.js'
import { createRedis } from '../src/redis.js'
import { createApp } from '../src/app.js'
import { createTracker } from '../src/tracking.js'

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
  const tracker = createTracker({ redis, config })
  const app = createApp({ config, pool, redis, tracker })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')

  return {
    base: `http://127.0.0.1:${server.address().port}`,
    config,
    pool,
    redis,
    tracker,
    async close() {
      await tracker.close()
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

// ---------------------------------------------------------------- dispatch

let worlds = 0
// Actors in a fresh neighbourhood, 0.25 degrees (about 28 km) from the previous one, so riders
// created by another test are never inside the 5 km dispatch radius.
export async function world(app, { riders = 0, customers = 1, restaurants = 1, capacity = 2 } = {}) {
  const near = { lat: 10 + 0.25 * worlds++, lng: 76.7 }
  const res = await http(app.base)('POST', '/api/eval/actors', {
    body: { riders, customers, restaurants, rider_capacity: capacity, near },
  })
  if (res.status !== 200) throw new Error('fixture failed: ' + res.status)
  return { near, ...res.body }
}

// A point `meters` north of p (one degree of latitude is about 111.195 km).
export const north = (p, meters) => ({ lat: +(p.lat + meters / 111_195).toFixed(7), lng: p.lng })

export async function ping(app, rider, point) {
  const res = await http(app.base)('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: point })
  if (res.status !== 200) throw new Error('ping failed: ' + res.status)
}

export const liveKey = (app, rider) => `${app.config.ns}:live:${rider.id}`

// Place, pay, accept and mark READY, so the order has its match task. Returns the order ID.
// `drop` sets the delivery point (default: the customer's own location).
export async function readyOrder(app, w, { customer = w.customers[0], shop = w.restaurants[0], drop } = {}) {
  const call = http(app.base)
  const placed = await call('POST', '/api/orders', {
    token: customer.token, headers: { 'Idempotency-Key': randomUUID() },
    body: { restaurant_id: shop.id, total: 250, ...(drop && { delivery_location: drop }) },
  })
  const id = placed.body.id
  if ((await pay(app, id, 250)).status !== 200) throw new Error('payment failed')
  for (const status of ['ACCEPTED', 'READY']) {
    const res = await call('POST', `/api/orders/${id}/status`, { token: shop.token, body: { status } })
    if (res.status !== 200) throw new Error(`${status} failed: ${res.status}`)
  }
  return id
}

// Polls fn until it returns something truthy, or fails after `timeout` ms.
export async function eventually(fn, { timeout = 5000, every = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, every))
  }
}

// ---------------------------------------------------------------- tracking stream

// Opens an SSE stream. A non-SSE answer (an error) comes back as { status, body }. Otherwise
// next() returns the next frame { id, kind, data }, or null once the server ends the stream.
export async function sse(base, path, { token, headers = {} } = {}) {
  const controller = new AbortController()
  const res = await fetch(base + path, {
    headers: { ...(token && { Authorization: 'Bearer ' + token }), ...headers },
    signal: controller.signal,
  })
  if (!res.headers.get('content-type')?.includes('text/event-stream')) {
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined }
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest = ''
  let ended = false
  function parse(block) {
    const frame = { id: null, kind: null, data: null }
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) frame.id = Number(line.slice(4))
      else if (line.startsWith('event: ')) frame.kind = line.slice(7)
      else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6))
    }
    return frame.data === null ? null : frame // comments and retry lines carry no data
  }
  return {
    status: res.status,
    headers: res.headers,
    async next(timeout = 5000) {
      const deadline = Date.now() + timeout
      for (;;) {
        const boundary = rest.indexOf('\n\n')
        if (boundary !== -1) {
          const frame = parse(rest.slice(0, boundary))
          rest = rest.slice(boundary + 2)
          if (frame) return frame
          continue
        }
        if (ended) return null
        let timer
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('no SSE frame in time')), Math.max(1, deadline - Date.now()))
          }),
        ]).finally(() => clearTimeout(timer))
        if (chunk.done) ended = true
        else rest += chunk.value
      }
    },
    close: () => controller.abort(),
  }
}
