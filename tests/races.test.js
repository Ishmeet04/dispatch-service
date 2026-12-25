// Races you can repeat (workbook p. 21). Requests start together with Promise.all, so the OS
// interleaves them differently on every run, and the STORED ROWS are inspected, not just the
// responses. Two independent dispatchers share one database and one Redis, exactly like two
// worker processes in production.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, http, world, north, ping, pay, liveKey, readyOrder, eventually } from './helpers.js'
import { startJobs } from '../src/jobs.js'
import { candidates } from '../src/geo.js'

test('dispatch races', async t => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const rows = async (sql, params) => (await app.pool.query(sql, params)).rows
  const inboxOf = async rider =>
    (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers
  const tap = (rider, offerId) =>
    call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token })
  const move = (who, id, status) => call('POST', `/api/orders/${id}/status`, { token: who.token, body: { status } })
  const offerFor = (rider, orderId) =>
    eventually(async () => (await inboxOf(rider)).find(o => o.order_id === orderId), { what: 'an offer' })
  // Placed, paid and ACCEPTED, so a READY request is all that is left.
  const acceptedOrder = async (w, shop = w.restaurants[0]) => {
    const placed = await call('POST', '/api/orders', {
      token: w.customers[0].token, headers: { 'Idempotency-Key': randomUUID() },
      body: { restaurant_id: shop.id, total: 250 },
    })
    assert.equal((await pay(app, placed.body.id, 250)).status, 200)
    assert.equal((await move(shop, placed.body.id, 'ACCEPTED')).status, 200)
    return placed.body.id
  }
  // What the three unique indexes and the slot check promise, read from the stored rows.
  const breaches = () => rows(`
    SELECT 'two live offers for one order' AS problem, order_id::text AS id
    FROM offers WHERE state IN ('OPEN', 'ACCEPTED') GROUP BY order_id HAVING count(*) > 1
    UNION ALL
    SELECT 'rider over capacity', f.rider_id::text
    FROM offers f JOIN riders r ON r.id = f.rider_id
    WHERE f.state IN ('OPEN', 'ACCEPTED') GROUP BY f.rider_id, r.capacity HAVING count(*) > r.capacity
    UNION ALL
    SELECT 'two winners for one order', order_id::text
    FROM offers WHERE accepted_at IS NOT NULL GROUP BY order_id HAVING count(*) > 1`)

  const workers = [startJobs(deps, { relayEvery: 50 }), startJobs(deps, { relayEvery: 50 })]
  const done = workers.map(() => 0)
  workers.forEach((jobs, i) => jobs.worker.on('completed', () => { done[i]++ }))

  try {
    await t.test('two workers, 60 orders READY at once, 50 rider slots: one rider per order, no slot overbooked', async () => {
      const w = await world(app, { riders: 25, restaurants: 3, capacity: 2 })
      await Promise.all(w.riders.map((r, i) => ping(app, r, north(w.near, 50 + 40 * i))))
      const ids = await Promise.all(Array.from({ length: 60 }, (_, i) => acceptedOrder(w, w.restaurants[i % 3])))
      const ready = await Promise.all(ids.map((id, i) => move(w.restaurants[i % 3], id, 'READY')))
      assert.ok(ready.every(r => r.status === 200))

      // Riders accept every offer they see and deliver 300 ms later, so slots stay busy and
      // the ten orders that do not fit at first must wait for a slot to free up.
      const assigned = new Map()
      const deliveries = []
      const seen = []
      const end = Date.now() + 30_000
      while (assigned.size < ids.length) {
        assert.ok(Date.now() < end, `only ${assigned.size} of ${ids.length} orders assigned in 30 s`)
        await Promise.all(w.riders.map(async rider => {
          for (const offer of await inboxOf(rider)) {
            const res = await tap(rider, offer.offer_id)
            if (res.status !== 200) continue
            assert.ok(!assigned.has(offer.order_id), 'an order was accepted twice')
            assigned.set(offer.order_id, rider.id)
            deliveries.push(sleep(300).then(async () => {
              assert.equal((await move(rider, offer.order_id, 'PICKED_UP')).status, 200)
              assert.equal((await move(rider, offer.order_id, 'DELIVERED')).status, 200)
            }))
          }
        }))
        seen.push(...await breaches())
        await sleep(50)
      }
      await Promise.all(deliveries)
      assert.deepEqual(seen, [], 'no breach in any snapshot taken during the run')

      const winners = await rows(
        'SELECT order_id, rider_id FROM offers WHERE accepted_at IS NOT NULL AND order_id = ANY($1::uuid[])', [ids])
      assert.equal(winners.length, 60)
      for (const row of winners) assert.equal(assigned.get(row.order_id), row.rider_id)
      const [{ delivered }] = await rows(
        "SELECT count(*)::int AS delivered FROM orders WHERE id = ANY($1::uuid[]) AND status = 'DELIVERED'", [ids])
      assert.equal(delivered, 60)
      assert.ok(done[0] > 0 && done[1] > 0, `both workers ran jobs (${done[0]} and ${done[1]})`)
    })

    await t.test('capacity two: A already holds an order, so two new orders split between A and B (check 6)', async () => {
      const w = await world(app, { riders: 2, capacity: 2 })
      const [a, b] = w.riders
      await ping(app, a, north(w.near, 111))
      await ping(app, b, north(w.near, 555))
      const first = await readyOrder(app, w)
      assert.equal((await tap(a, (await offerFor(a, first)).offer_id)).status, 200)

      const extra = [await acceptedOrder(w), await acceptedOrder(w)]
      await Promise.all(extra.map(id => move(w.restaurants[0], id, 'READY')))
      const findOne = rider => eventually(async () => (await inboxOf(rider)).find(o => extra.includes(o.order_id)),
        { what: 'an offer for one of the new orders' })
      const [near, far] = await Promise.all([findOne(a), findOne(b)])
      assert.notEqual(near.order_id, far.order_id, 'A and B split the two orders')
      assert.equal((await inboxOf(a)).length, 1, 'A has one slot left')
      assert.equal((await inboxOf(b)).length, 1)

      const taps = await Promise.all(Array.from({ length: 8 }, () => tap(a, near.offer_id)))
      assert.deepEqual(taps.map(r => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409])
      for (const id of extra) assert.equal((await move(w.restaurants[0], id, 'CANCELLED')).status, 200)
      assert.equal((await inboxOf(a)).length + (await inboxOf(b)).length, 0, 'cancellation leaked no offer')
      const live = await rows("SELECT order_id FROM offers WHERE rider_id = $1 AND state IN ('OPEN', 'ACCEPTED')", [a.id])
      assert.deepEqual(live.map(r => r.order_id), [first], 'only the first order still holds a slot')
    })

    await t.test('cancel and accept race on a READY order: both commit orders end consistent', async () => {
      const w = await world(app, { riders: 1, capacity: 2 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const outcomes = { acceptFirst: 0, cancelFirst: 0 }
      // A small head start for one side (negative: the cancel starts first; positive: the tap
      // does) makes both commit orders happen, with the requests still overlapping.
      const lag = [-40, -20, -10, -5, 0, 0, 5, 10, 20, 40]
      for (let round = 0; round < lag.length; round++) {
        const id = await readyOrder(app, w)
        const offer = await offerFor(a, id)
        const [taken, cancelled] = await Promise.all([
          sleep(Math.max(0, -lag[round])).then(() => tap(a, offer.offer_id)),
          sleep(Math.max(0, lag[round])).then(() => move(w.restaurants[0], id, 'CANCELLED')),
        ])
        // The restaurant may cancel a READY order whether or not a rider has accepted it.
        assert.equal(cancelled.status, 200)
        if (taken.status === 200) {
          outcomes.acceptFirst++ // the accept committed first; the cancel then closed the offer
        } else {
          assert.equal(taken.status, 409) // the cancel committed first: the tap finds it closed
          assert.equal(taken.body.error.code, 'offer_closed')
          outcomes.cancelFirst++
        }
        const [order] = await rows('SELECT status FROM orders WHERE id = $1', [id])
        assert.equal(order.status, 'CANCELLED')
        assert.deepEqual(await rows("SELECT 1 FROM offers WHERE order_id = $1 AND state IN ('OPEN', 'ACCEPTED')", [id]), [])
        assert.deepEqual(await rows('SELECT 1 FROM dispatch_tasks WHERE order_id = $1', [id]), [])
      }
      // Ten rounds with capacity two also prove no round leaked a slot.
      t.diagnostic(`accept committed first ${outcomes.acceptFirst} times, cancel first ${outcomes.cancelFirst} times`)
      assert.ok(outcomes.acceptFirst > 0 && outcomes.cancelFirst > 0, 'both commit orders were exercised')
    })

    await t.test('presence boundary: online until the key expires, never later than liveUntil', async () => {
      const w = await world(app, { riders: 1 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const expiresAt = Date.now() + 300
      await app.redis.pexpire(liveKey(app, a), 300) // as if the last ping was 59.7 s ago
      const before = await candidates(deps, w.near)
      assert.deepEqual(before.map(r => r.id), [a.id], 'still online just before the boundary')
      assert.ok(before[0].liveUntil.getTime() <= expiresAt + 20, 'liveUntil is never later than the real expiry')
      await eventually(async () => (await candidates(deps, w.near)).length === 0, { what: 'the rider to go offline' })
      assert.ok(Date.now() >= before[0].liveUntil.getTime(), 'offline only after the promised deadline')
    })

    assert.deepEqual(await breaches(), [], 'no breach left anywhere in the database')
  } finally {
    await Promise.all(workers.map(jobs => jobs.close()))
    await app.close()
  }
})
