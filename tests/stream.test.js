// Day 4: the live tracking stream (workbook pp. 23 and 31). Authorization before any SSE
// header, snapshot -> status -> location frames, an offline rider, the final frame without GPS,
// reconnecting with Last-Event-ID, and listeners removed on disconnect.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { startApp, http, world, ping, pay, liveKey, sse, eventually } from './helpers.js'
import { match } from '../src/dispatch.js'

test('live tracking stream', async t => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const w = await world(app, { riders: 1, customers: 2 })
  const [rider] = w.riders
  const [buyer, outsider] = w.customers
  const [shop] = w.restaurants
  const spot = dLat => ({ lat: +(w.near.lat + dLat).toFixed(6), lng: w.near.lng })
  const track = (id, actor = buyer, headers) => sse(app.base, `/api/orders/${id}/track`, { token: actor?.token, headers })
  const move = async (id, status, actor) => {
    const res = await call('POST', `/api/orders/${id}/status`, { token: actor.token, body: { status } })
    assert.equal(res.status, 200, `${status}: ${JSON.stringify(res.body)}`)
  }
  const place = async () => (await call('POST', '/api/orders', {
    token: buyer.token, headers: { 'Idempotency-Key': randomUUID() },
    body: { restaurant_id: shop.id, total: 250, delivery_location: spot(0.010) },
  })).body.id
  async function assign(id) {
    await ping(app, rider, w.near)
    const { rows: [task] } = await app.pool.query('SELECT rev FROM dispatch_tasks WHERE order_id = $1', [id])
    const offered = await match(deps, { orderId: id, rev: task.rev })
    const tap = await call('POST', `/api/riders/${rider.id}/offers/${offered.offerId}/accept`, { token: rider.token })
    assert.equal(tap.status, 200)
  }
  // Collects frames until the server ends the stream.
  async function rest(s) {
    const frames = []
    for (let f = await s.next(); f; f = await s.next()) frames.push(f)
    return frames
  }

  try {
    const id = await place()

    await t.test('strangers get a JSON error before any SSE header', async () => {
      const cases = [[null, 401, 'unauthorized'], [outsider, 403, 'forbidden'], [shop, 403, 'forbidden'],
        [rider, 403, 'forbidden']]
      for (const [actor, status, code] of cases) {
        const res = await track(id, actor)
        assert.equal(res.status, status)
        assert.equal(res.body.error.code, code)
      }
      const missing = await track(randomUUID())
      assert.deepEqual([missing.status, missing.body.error.code], [404, 'not_found'])
    })

    let pickedUpId
    await t.test('snapshot, then status, payment and assignment changes, then live GPS', async () => {
      const s = await track(id)
      assert.equal(s.status, 200)
      assert.match(s.headers.get('content-type'), /^text\/event-stream/)
      assert.equal(s.headers.get('x-accel-buffering'), 'no')
      assert.match(s.headers.get('cache-control'), /no-cache/)

      const first = await s.next()
      assert.equal(first.kind, 'snapshot')
      assert.equal(first.data.status, 'PLACED')
      assert.equal(first.data.eta_seconds, null, 'unpaid: no ETA')

      assert.equal((await pay(app, id, 250)).status, 200)
      const paid = await s.next()
      assert.deepEqual([paid.kind, paid.data.paid], ['snapshot', true], 'a payment is a change without a status change')
      assert.ok(paid.data.eta_seconds > 0)
      assert.ok(paid.id > first.id)

      await move(id, 'ACCEPTED', shop)
      const accepted = await s.next()
      assert.deepEqual([accepted.kind, accepted.data.status], ['status', 'ACCEPTED'])
      await move(id, 'READY', shop)
      assert.equal((await s.next()).data.status, 'READY')

      await assign(id)
      const assigned = await s.next()
      assert.equal(assigned.kind, 'snapshot')
      assert.equal(assigned.data.rider_id, rider.id)
      assert.deepEqual(assigned.data.rider_location && [assigned.data.rider_location.lat, assigned.data.rider_location.online],
        [w.near.lat, true])

      await move(id, 'PICKED_UP', rider)
      const picked = await s.next()
      assert.deepEqual([picked.kind, picked.data.status, picked.data.eta_seconds], ['status', 'PICKED_UP', 246])
      pickedUpId = picked.id

      await ping(app, rider, spot(0.007))
      const closer = await s.next()
      assert.equal(closer.kind, 'location')
      assert.equal(closer.id, null, 'GPS frames carry no event ID')
      assert.equal(closer.data.eta_seconds, 106, 'the ETA falls as the rider approaches')

      // Silence: the presence key expires. The stream notices on its next read.
      await app.redis.del(liveKey(app, rider))
      await app.redis.publish(app.config.ns + '.gps', rider.id)
      const silent = await s.next()
      assert.equal(silent.kind, 'location')
      assert.deepEqual([silent.data.rider_location, silent.data.rider_online, silent.data.eta_seconds],
        [null, false, null])
      assert.equal(silent.data.rider_id, rider.id, 'offline, but still assigned')

      await ping(app, rider, spot(0.009))
      assert.equal((await s.next()).data.rider_online, true)

      await move(id, 'DELIVERED', rider)
      const frames = await rest(s)
      assert.equal(frames.length, 1)
      const [final] = frames
      assert.deepEqual([final.kind, final.data.status, final.data.eta_seconds, final.data.rider_location],
        ['status', 'DELIVERED', 0, null], 'the last frame clears the location, then the stream ends')
    })

    await t.test('Last-Event-ID replays the missed change without its old position', async () => {
      const s = await track(id, buyer, { 'Last-Event-ID': String(pickedUpId) })
      const frames = await rest(s)
      assert.deepEqual(frames.map(f => [f.kind, f.data.status]), [['status', 'DELIVERED'], ['snapshot', 'DELIVERED']])
      assert.equal(frames[0].data.historical, true)
      assert.equal(frames[0].data.rider_location, null)
      assert.equal(frames[1].data.eta_seconds, 0)
    })

    await t.test('a closed order gets one terminal snapshot; a bad or future Last-Event-ID counts as new', async () => {
      for (const header of [undefined, 'abc', '-1', '99999999999']) {
        const frames = await rest(await track(id, buyer, header && { 'Last-Event-ID': header }))
        assert.deepEqual(frames.map(f => [f.kind, f.data.status]), [['snapshot', 'DELIVERED']], `header ${header}`)
      }
    })

    await t.test('an admin may watch any order', async () => {
      const { issue } = await import('../src/auth.js')
      const admin = { token: issue(randomUUID(), 'admin', app.config.jwtSecret) }
      const frames = await rest(await track(id, admin))
      assert.equal(frames[0].kind, 'snapshot')
    })

    await t.test('closing the connection removes every listener', async () => {
      const open = await place()
      const s = await track(open)
      assert.equal((await s.next()).kind, 'snapshot')
      assert.ok(app.tracker.sizes().streams >= 1)
      s.close()
      await eventually(() => {
        const sizes = app.tracker.sizes()
        return sizes.orders === 0 && sizes.riders === 0 && sizes.streams === 0
      }, { what: 'listener maps to empty' })
    })
  } finally {
    await app.close()
  }
})

// pump() against a fake response, to control exactly when writes block (workbook p. 31).
import { EventEmitter } from 'node:events'
import { pump } from '../src/tracking.js'

function fakeResponse() {
  const res = new EventEmitter()
  Object.assign(res, {
    accept: true, // what write() returns: false means "buffered, wait for drain"
    written: [],
    ended: false,
    destroyed: false,
    status() { return res },
    set() { return res },
    flushHeaders() {},
    write(text) { res.written.push(text); return res.accept },
    end() { res.ended = true },
    destroy() { res.destroyed = true },
  })
  return res
}
const settle = () => new Promise(resolve => setTimeout(resolve, 15))

test('pump: one reader at a time; many wake-ups during a read cost one more read', async () => {
  const res = fakeResponse()
  let reads = 0
  let finish
  const readNext = () => new Promise(resolve => {
    reads++
    finish = () => resolve({ frames: [`data: ${reads}\n\n`], terminal: false })
  })
  let wake
  const stop = pump(res, readNext, w => { wake = w; return () => {} }, { refreshMs: 60_000 })
  assert.equal(reads, 1)
  for (let i = 0; i < 50; i++) wake() // 50 pings arrive while the first read is running
  assert.equal(reads, 1, 'no second reader starts')
  finish()
  await settle()
  assert.equal(reads, 2, 'the 50 wake-ups collapse into ONE more read, which sees the latest data')
  finish()
  await settle()
  assert.equal(reads, 2)
  stop()
  assert.equal(res.ended, true)
})

test('pump: a slow client blocks reads until drain, and a stalled one is dropped', async () => {
  const res = fakeResponse()
  let reads = 0
  const readNext = async () => { reads++; return { frames: ['data: {}\n\n'], terminal: false } }
  let wake
  pump(res, readNext, w => { wake = w; return () => {} }, { refreshMs: 20, stallMs: 80 })
  await settle()
  const before = reads
  res.accept = false // the socket buffer is full from now on
  wake()
  await settle()
  const blockedAt = reads
  assert.equal(blockedAt, before + 1, 'the write that filled the buffer')
  wake()
  wake()
  await settle()
  assert.equal(reads, blockedAt, 'blocked: nothing more is read or written')
  res.accept = true
  res.emit('drain')
  await settle()
  assert.ok(reads > blockedAt, 'drain resumes the stream')

  res.accept = false
  wake()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(res.destroyed, true, 'stalled for longer than stallMs: dropped')
})
