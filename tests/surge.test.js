// Bonus: surge-aware assignment (workbook p. 25). Riders 6 and 7 km away are outside the
// normal 5 km radius; with 10 orders waiting the radius becomes 10 km, nearest first.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startApp, http, world, north, ping, readyOrder } from './helpers.js'
import { match, searchRadius } from '../src/dispatch.js'

test('surge: a backlog of 10 due match tasks widens the radius from 5 to 10 km', async () => {
  const app = await startApp() // its own schema: the backlog is exactly what this test creates
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const rows = async (sql, params) => (await app.pool.query(sql, params)).rows
  const rev = async id => (await rows('SELECT rev FROM dispatch_tasks WHERE order_id = $1', [id]))[0].rev
  const allDue = () => rows("UPDATE dispatch_tasks SET due_at = clock_timestamp() WHERE kind = 'match'")
  try {
    const w = await world(app, { riders: 2 })
    const [six, seven] = w.riders
    await ping(app, seven, north(w.near, 7000))
    await ping(app, six, north(w.near, 6000))

    const first = await readyOrder(app, w)
    assert.deepEqual(await searchRadius(app.pool), { km: 5, surge: false, waiting: 1 })
    assert.equal((await match(deps, { orderId: first, rev: await rev(first) })).outcome, 'waiting',
      'one order waiting: both riders are outside 5 km')

    for (let i = 0; i < 9; i++) await readyOrder(app, w)
    await allDue()
    assert.deepEqual(await searchRadius(app.pool), { km: 10, surge: true, waiting: 10 })
    const result = await match(deps, { orderId: first, rev: await rev(first) })
    assert.equal(result.outcome, 'offered')
    assert.equal(result.riderId, six.id, 'nearest first, also inside the wider radius')
    assert.equal(result.surge, true)

    const [offer] = await rows('SELECT distance_km, surge FROM offers WHERE order_id = $1', [first])
    assert.equal(offer.surge, true, 'the offer records that surge was on')
    assert.ok(Math.abs(offer.distance_km - 6) < 0.01, `distance recorded: ${offer.distance_km}`)
    const inbox = (await call('GET', `/api/riders/${six.id}/offers`, { token: six.token })).body.offers
    assert.deepEqual([inbox[0].order_id, inbox[0].surge, inbox[0].distance_km], [first, true, 6])
  } finally {
    await app.close()
  }
})
