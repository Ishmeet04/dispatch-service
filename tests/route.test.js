// Bonus: two orders on one route (workbook p. 25). The planner is checked against brute force
// on random cases, then end to end: one rider carries two orders, sees one plan, and each
// customer's ETA counts the stops before theirs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startApp, http, world, north, ping, readyOrder, sse } from './helpers.js'
import { km, tripSeconds } from '../src/eta.js'
import { planRoute, stopsOf, stopsUntil, routeView } from '../src/route.js'
import { match } from '../src/dispatch.js'

// Every legal sequence: each order's stops in their own order (pickup before drop-off).
function legalSequences(lists) {
  const out = []
  const walk = (next, path) => {
    if (lists.every((l, i) => next[i] === l.length)) return out.push(path)
    lists.forEach((l, i) => {
      if (next[i] < l.length) walk(next.map((n, j) => (j === i ? n + 1 : n)), [...path, l[next[i]]])
    })
  }
  walk(lists.map(() => 0), [])
  return out
}
const pathKm = (start, stops) =>
  stops.reduce(([at, d], s) => [s, d + (at ? km(at, s) : 0)], [start, 0])[1]

// A small deterministic random source, so a failure can be replayed.
function rng(seed) {
  let x = seed
  return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
}
const near = { lat: 30.7, lng: 76.78 }
const point = r => ({ lat: near.lat + (r() - 0.5) * 0.06, lng: near.lng + (r() - 0.5) * 0.06 }) // ~6 km box
const job = (r, id) => ({ order_id: id, status: r() < 0.3 ? 'PICKED_UP' : 'READY', pickup: point(r), drop: point(r) })

test('stops: READY gives pickup then drop-off, PICKED_UP gives the drop-off only', () => {
  const j = { order_id: 'a', status: 'READY', pickup: { lat: 1, lng: 2 }, drop: { lat: 3, lng: 4 } }
  assert.deepEqual(stopsOf(j).map(s => [s.kind, s.lat]), [['pickup', 1], ['drop', 3]])
  assert.deepEqual(stopsOf({ ...j, status: 'PICKED_UP' }).map(s => s.kind), ['drop'])
  const two = [j, { ...j, order_id: 'b' }].map(stopsOf)
  assert.equal(legalSequences(two).length, 6, 'two READY orders: 4! / 4 = 6 legal sequences')
})

test('two orders: the plan is the shortest legal sequence (500 random cases against brute force)', () => {
  const r = rng(42)
  for (let n = 0; n < 500; n++) {
    const start = n % 10 === 0 ? null : point(r) // every tenth case: rider silent
    const jobs = [job(r, 'a'), job(r, 'b')]
    const plan = planRoute(start, jobs)
    const best = Math.min(...legalSequences(jobs.map(stopsOf)).map(seq => pathKm(start, seq)))
    assert.ok(Math.abs(plan.km - best) < 1e-9, `case ${n}: ${plan.km} vs ${best}`)
    assert.ok(Math.abs(pathKm(start, plan.stops) - plan.km) < 1e-9, 'km matches the stops')
    for (const id of ['a', 'b']) {
      const kinds = plan.stops.filter(s => s.order_id === id).map(s => s.kind)
      const status = jobs.find(j => j.order_id === id).status
      assert.deepEqual(kinds, status === 'READY' ? ['pickup', 'drop'] : ['drop'])
    }
  }
})

test('more than two orders: nearest feasible stop, every stop once, pickups first', () => {
  const r = rng(7)
  for (let n = 0; n < 200; n++) {
    const start = point(r)
    const jobs = ['a', 'b', 'c'].map(id => job(r, id))
    const plan = planRoute(start, jobs)
    const lists = jobs.map(stopsOf)
    assert.equal(plan.stops.length, lists.flat().length)
    // Replay: each step must be the closest of the stops allowed at that moment.
    const key = s => `${s.kind}:${s.order_id}`
    const next = lists.map(() => 0)
    let at = start
    for (const stop of plan.stops) {
      const allowed = lists.map((l, i) => l[next[i]]).filter(Boolean)
      assert.ok(allowed.some(s => key(s) === key(stop)), 'only the first remaining stop of an order may come next')
      assert.equal(km(at, stop), Math.min(...allowed.map(s => km(at, s))))
      next[lists.findIndex(l => l.some(s => key(s) === key(stop)))] += 1
      at = stop
    }
    const best = Math.min(...legalSequences(lists).map(seq => pathKm(start, seq)))
    assert.ok(plan.km >= best - 1e-9, 'a heuristic is never shorter than the optimum')
  }
})

test('stopsUntil and routeView: per-stop ETAs follow the same trip formula as the order view', () => {
  const start = north(near, -500)
  const jobs = [
    { order_id: 'a', status: 'READY', pickup: near, drop: north(near, 2000) },
    { order_id: 'b', status: 'READY', pickup: near, drop: north(near, 1000) },
  ]
  const plan = planRoute(start, jobs)
  assert.deepEqual(plan.stops.map(s => `${s.kind}:${s.order_id}`), ['pickup:a', 'pickup:b', 'drop:b', 'drop:a'],
    'both pickups first (the earlier order on a tie), then the nearer drop-off')
  assert.equal(stopsUntil(plan, 'b').length, 3)
  assert.equal(stopsUntil(plan, 'zzz'), null)

  const now = new Date('2026-12-26T12:00:00Z')
  const live = { ...start, at: now.getTime() - 2000 }
  const v = routeView('r1', live, now, jobs)
  assert.equal(v.orders, 2)
  assert.equal(v.rider_online, true)
  assert.deepEqual(v.stops.map(s => s.eta_seconds), plan.stops.map((_, i) => tripSeconds(start, plan.stops.slice(0, i + 1))))
  assert.equal(v.eta_seconds, v.stops.at(-1).eta_seconds)
  assert.equal(v.stops[0].km_from_previous, 0.5)
  assert.equal(v.stops[1].km_from_previous, 0, 'same restaurant counter')
  assert.equal(v.stops[0].eta, new Date(now.getTime() + v.stops[0].eta_seconds * 1000).toISOString())

  const silent = routeView('r1', null, now, jobs)
  assert.equal(silent.rider_online, false)
  assert.deepEqual(silent.stops.map(s => s.eta_seconds), [null, null, null, null])
  assert.equal(silent.stops[0].km_from_previous, null, 'no position, no first leg')
  assert.equal(routeView('r1', undefined, now, []).rider_online, null, 'Redis unknown')
  assert.deepEqual(routeView('r1', live, now, []).stops, [])
})

test('one rider, two orders: one plan for the rider, a fair ETA for each customer', async () => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const rev = async id => (await app.pool.query('SELECT rev FROM dispatch_tasks WHERE order_id = $1', [id])).rows[0].rev
  try {
    const w = await world(app, { riders: 1, customers: 2, capacity: 2 })
    const [rider] = w.riders
    const [c1, c2] = w.customers
    const start = north(w.near, -500)
    await ping(app, rider, start)

    // Order 1 goes 2 km north, order 2 only 1 km: both from the same restaurant.
    const take = async (customer, drop) => {
      const id = await readyOrder(app, w, { customer, drop })
      const offered = await match(deps, { orderId: id, rev: await rev(id) })
      assert.equal(offered.riderId, rider.id, 'the only rider, while a slot is free')
      const res = await call('POST', `/api/riders/${rider.id}/offers/${offered.offerId}/accept`, { token: rider.token })
      assert.equal(res.status, 200)
      return id
    }
    const o1 = await take(c1, north(w.near, 2000))
    const o2 = await take(c2, north(w.near, 1000))

    const route = (await call('GET', `/api/riders/${rider.id}/route`, { token: rider.token })).body
    assert.deepEqual(route.stops.map(s => `${s.kind}:${s.order_id}`), [`pickup:${o1}`, `pickup:${o2}`, `drop:${o2}`, `drop:${o1}`])
    assert.equal(route.orders, 2)
    assert.equal(route.total_km, 2.5)
    assert.equal((await call('GET', `/api/riders/${rider.id}/route`, { token: c1.token })).status, 403, 'customers never see the plan')

    const etaOf = async (id, customer) => (await call('GET', `/api/orders/${id}`, { token: customer.token })).body.eta_seconds
    const stops = route.stops.map(s => ({ lat: s.lat, lng: s.lng }))
    assert.equal(await etaOf(o2, c2), tripSeconds(start, stops.slice(0, 3)), 'order 2 is dropped on the way')
    assert.equal(await etaOf(o1, c1), tripSeconds(start, stops), 'order 1 waits for order 2\'s stops too')
    assert.equal(route.stops.at(-1).eta_seconds, await etaOf(o1, c1), 'rider plan and customer ETA agree')

    // Order 1's stream: picking up order 2 removes a stop before order 1, with no GPS change.
    const stream = await sse(app.base, `/api/orders/${o1}/track`, { token: c1.token })
    const first = await stream.next()
    assert.equal(first.kind, 'snapshot')
    assert.equal(first.data.eta_seconds, tripSeconds(start, stops))
    const picked = await call('POST', `/api/orders/${o2}/status`, { token: rider.token, body: { status: 'PICKED_UP' } })
    assert.equal(picked.status, 200)
    const moved = await stream.next(8000) // the 5-second refresh finds the shorter route
    assert.equal(moved.kind, 'location')
    const after = planRoute(start, [
      { order_id: o1, status: 'READY', pickup: w.near, drop: north(w.near, 2000) },
      { order_id: o2, status: 'PICKED_UP', pickup: w.near, drop: north(w.near, 1000) },
    ])
    assert.equal(moved.data.eta_seconds, tripSeconds(start, stopsUntil(after, o1)))
    assert.ok(moved.data.eta_seconds < first.data.eta_seconds)
    stream.close()

    // Deliver order 2: order 1 is alone again, so its ETA is the plain single-order trip.
    const done = await call('POST', `/api/orders/${o2}/status`, { token: rider.token, body: { status: 'DELIVERED' } })
    assert.equal(done.status, 200)
    const alone = (await call('GET', `/api/riders/${rider.id}/route`, { token: rider.token })).body
    assert.deepEqual(alone.stops.map(s => s.kind), ['pickup', 'drop'])
    assert.equal(await etaOf(o1, c1), tripSeconds(start, [w.near, north(w.near, 2000)]))
  } finally {
    await app.close()
  }
})
