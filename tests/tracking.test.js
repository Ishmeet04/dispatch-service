// Day 4: the ETA rules (workbook p. 22) and the shared order view that GET /api/orders/:id,
// the live stream and the support assistant all return.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { startApp, http, world, ping, pay, liveKey } from './helpers.js'
import { etaSeconds, tripSeconds, km } from '../src/eta.js'
import { match } from '../src/dispatch.js'

const at = lat => ({ lat, lng: 76.73 })

test('ETA rules: the worked example, the stages and the cases with no honest estimate', () => {
  const pickup = at(30.640)
  const drop = at(30.650)
  const now = new Date('2026-12-26T10:00:00Z')
  const seconds = ago => new Date(now.getTime() - ago * 1000)
  const eta = facts => etaSeconds({ paid: true, statusAt: now, now, pickup, drop, assigned: false, ...facts })

  // Workbook p. 22: after pickup, 1.112 km -> ceil(1.112 x 180) + 45 = 246 s; 0.334 km -> 106 s.
  assert.equal(eta({ status: 'PICKED_UP', assigned: true, rider: at(30.640) }), 246)
  assert.equal(eta({ status: 'PICKED_UP', assigned: true, rider: at(30.647) }), 106)
  assert.equal(eta({ status: 'PICKED_UP', assigned: true, rider: drop }), 45) // the hand-off remains
  assert.equal(eta({ status: 'DELIVERED', assigned: true, rider: drop }), 0)

  // Paid, no rider yet: kitchen time left + 180 s dispatch + 90 s of stops + the direct ride.
  const ride = 180 * km(pickup, drop) // 200.15 s
  assert.equal(eta({ status: 'PLACED' }), Math.ceil(840 + 180 + 90 + ride))
  assert.equal(eta({ status: 'ACCEPTED', statusAt: seconds(120) }), Math.ceil(600 + 180 + 90 + ride))
  assert.equal(eta({ status: 'ACCEPTED', statusAt: seconds(5000) }), Math.ceil(180 + 90 + ride), 'floored at zero')
  assert.equal(eta({ status: 'READY' }), Math.ceil(180 + 90 + ride))

  // Assigned and still READY: rider -> pickup -> customer, plus both stops.
  const rider = at(30.636)
  assert.equal(eta({ status: 'READY', assigned: true, rider }),
    Math.ceil(180 * (km(rider, pickup) + km(pickup, drop))) + 90)
  assert.equal(tripSeconds(rider, [pickup, drop]), eta({ status: 'READY', assigned: true, rider }))

  // No honest estimate: unpaid, cancelled, or an assigned rider silent for 60 s.
  assert.equal(eta({ status: 'PLACED', paid: false }), null)
  assert.equal(eta({ status: 'CANCELLED' }), null)
  assert.equal(eta({ status: 'PICKED_UP', assigned: true, rider: null }), null)
})

test('the shared order view follows one order from unpaid to delivered', async () => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  try {
    const w = await world(app, { riders: 1 })
    const [rider] = w.riders
    const [customer] = w.customers
    const [shop] = w.restaurants
    const spot = dLat => ({ lat: +(w.near.lat + dLat).toFixed(6), lng: w.near.lng })
    const drop = spot(0.010) // 1.112 km north of the restaurant
    const read = async id => (await call('GET', `/api/orders/${id}`, { token: customer.token })).body
    const move = async (id, status, actor) => {
      const res = await call('POST', `/api/orders/${id}/status`, { token: actor.token, body: { status } })
      assert.equal(res.status, 200, `${status}: ${JSON.stringify(res.body)}`)
      return res.body
    }

    const placed = await call('POST', '/api/orders', {
      token: customer.token, headers: { 'Idempotency-Key': randomUUID() },
      body: { restaurant_id: shop.id, total: 250, delivery_location: drop },
    })
    const id = placed.body.id
    let v = placed.body
    assert.deepEqual([v.eta_seconds, v.eta, v.rider_location, v.rider_online], [null, null, null, null],
      'unpaid: nothing is being prepared')

    const ride = 180 * km(w.near, drop)
    assert.equal((await pay(app, id, 250)).status, 200)
    v = await read(id)
    assert.ok(v.eta_seconds <= Math.ceil(840 + 270 + ride) && v.eta_seconds >= Math.ceil(840 + 270 + ride) - 5,
      `paid PLACED: ${v.eta_seconds}`)
    assert.ok(Math.abs(Date.parse(v.eta) - (Date.now() + v.eta_seconds * 1000)) < 5000, 'eta = now + eta_seconds')

    v = await move(id, 'ACCEPTED', shop) // the status response carries the same view
    assert.ok(v.eta_seconds <= Math.ceil(720 + 270 + ride) && v.eta_seconds >= Math.ceil(720 + 270 + ride) - 5)
    v = await move(id, 'READY', shop)
    assert.equal(v.eta_seconds, Math.ceil(270 + ride), 'READY, no rider: no kitchen time left')

    // Assign: the rider pings 500 m south of the restaurant, the match job offers, the rider taps.
    await ping(app, rider, spot(-0.0045))
    const { rows: [task] } = await app.pool.query('SELECT rev FROM dispatch_tasks WHERE order_id = $1', [id])
    const offered = await match(deps, { orderId: id, rev: task.rev })
    assert.equal(offered.outcome, 'offered')
    const tap = await call('POST', `/api/riders/${rider.id}/offers/${offered.offerId}/accept`, { token: rider.token })
    assert.equal(tap.status, 200)
    v = tap.body
    assert.equal(v.rider_id, rider.id)
    assert.equal(v.status, 'READY')
    assert.deepEqual({ lat: v.rider_location.lat, lng: v.rider_location.lng, online: v.rider_location.online },
      { ...spot(-0.0045), online: true })
    assert.ok(Math.abs(Date.parse(v.rider_location.last_seen) - Date.now()) < 5000)
    assert.equal(v.eta_seconds, tripSeconds(spot(-0.0045), [w.near, drop]), 'rider -> pickup -> customer')

    await ping(app, rider, w.near)
    v = await move(id, 'PICKED_UP', rider)
    assert.equal(v.eta_seconds, 246, 'workbook p. 22: 1.112 km after pickup')
    await ping(app, rider, spot(0.007))
    assert.equal((await read(id)).eta_seconds, 106, 'closer: the ETA falls')

    await app.redis.del(liveKey(app, rider)) // as if the rider had been silent for 60 s
    v = await read(id)
    assert.equal(v.rider_id, rider.id, 'the assignment stays')
    assert.deepEqual([v.rider_location, v.rider_online, v.eta_seconds, v.eta], [null, false, null, null])

    await ping(app, rider, drop)
    assert.equal((await read(id)).eta_seconds, 45, 'at the door: only the hand-off remains')
    v = await move(id, 'DELIVERED', rider)
    assert.equal(v.eta_seconds, 0)
    assert.equal(v.rider_location, null, 'no GPS after delivery')
    assert.equal(v.rider_online, null)
    assert.equal(v.eta, v.delivered_at)
    assert.ok(v.delivered_at)
  } finally {
    await app.close()
  }
})
