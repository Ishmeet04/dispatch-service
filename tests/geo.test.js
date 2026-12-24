// Day 2 rider locations: Redis GEO + 60 s presence keys, nearest-first search, offline cleanup.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, http } from './helpers.js'
import { candidates, dropStale, keys, lastLocation, ping, sweepStale, PRESENCE_MS } from '../src/geo.js'

const shop = { lat: 30.765, lng: 76.782 }
const north = metres => ({ lat: +(shop.lat + metres / 111_195).toFixed(7), lng: shop.lng }) // 1° lat ≈ 111.195 km

test('rider locations', async t => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const k = keys(app.config.ns)
  try {
    const { body: actors } = await call('POST', '/api/eval/actors', {
      body: { riders: 6, customers: 1, near: shop, rider_capacity: 2 },
    })
    const { riders: [a, b, c, d, e, f], customers: [buyer] } = actors
    const report = (rider, body, token = rider.token) =>
      call('POST', `/api/riders/${rider.id}/location`, { token, body })

    await t.test('a ping stores the point, a 60 s presence key and a notification', async () => {
      const listener = app.redis.duplicate()
      try {
        await listener.subscribe(k.gps)
        const message = once(listener, 'message')
        const before = Date.now()
        const res = await report(a, { lat: 30.7661, lng: 76.7825 })
        assert.equal(res.status, 200)
        assert.equal(res.body.rider_id, a.id)
        assert.equal(Date.parse(res.body.online_until) - Date.parse(res.body.received_at), PRESENCE_MS)
        assert.deepEqual(await message, [k.gps, a.id])

        const [[lng, lat]] = await app.redis.geopos(k.geo, a.id)
        assert.ok(Math.abs(lat - 30.7661) < 1e-5 && Math.abs(lng - 76.7825) < 1e-5, 'GEO keeps longitude, latitude')
        const live = await lastLocation(deps, a.id)
        assert.equal(live.lat, 30.7661)
        assert.equal(live.online, true)
        assert.ok(live.at >= before && live.at <= Date.now(), 'freshness uses server receipt time')
        const ttl = await app.redis.pttl(k.live(a.id))
        assert.ok(ttl > PRESENCE_MS - 2000 && ttl <= PRESENCE_MS, `TTL ${ttl}`)
      } finally {
        listener.disconnect()
      }
    })

    await t.test('a later ping moves the same member; nothing is written to PostgreSQL', async () => {
      const events = async () => (await app.pool.query('SELECT count(*)::int AS n FROM events')).rows[0].n
      const eventsBefore = await events()
      for (const metres of [500, 400, 300]) assert.equal((await report(b, north(metres))).status, 200)
      const [[, lat]] = await app.redis.geopos(k.geo, b.id)
      assert.ok(Math.abs(lat - north(300).lat) < 1e-5)
      assert.equal(await app.redis.zcard(k.geo), 2, 'one member per rider, however often they ping')
      assert.equal(await events(), eventsBefore)
    })

    await t.test('only the rider themself may report their location', async () => {
      assert.equal((await report(c, north(100), b.token)).status, 403, 'another rider')
      assert.equal((await report(c, north(100), buyer.token)).status, 403, 'a customer')
      assert.equal((await report(c, north(100), null)).status, 401, 'no token')
      assert.equal((await call('POST', '/api/riders/not-a-uuid/location', { token: c.token, body: north(1) })).status, 403)
      assert.equal(await app.redis.zscore(k.geo, c.id), null, 'nothing stored')
    })

    await t.test('coordinates are validated before anything is written', async () => {
      const bad = [{ lat: 91, lng: 0 }, { lat: 85.06, lng: 0 }, { lat: 30, lng: 181 }, { lat: '30.7', lng: 76.7 },
        { lat: 30.7 }, {}, [30.7, 76.7]]
      for (const body of bad) {
        const res = await report(c, body)
        assert.equal(res.status, 422, JSON.stringify(body))
        assert.equal(res.body.error.code, 'validation_error')
      }
      assert.equal(await app.redis.exists(k.live(c.id)), 0)
    })

    await t.test('candidates: nearest first, offline riders skipped and cleaned up, radius respected', async () => {
      // Workbook p. 15: A is 100 m away but offline, B 250 m, C 400 m; D is 6 km away.
      await report(a, north(100))
      await report(b, north(250))
      await report(c, north(400))
      await report(d, north(6000))
      await app.redis.del(k.live(a.id)) // A goes silent: presence gone, point still indexed
      const { rows: [{ now }] } = await app.pool.query('SELECT clock_timestamp() AS now')

      const found = await candidates(deps, shop)
      assert.deepEqual(found.map(x => x.id), [b.id, c.id])
      assert.ok(Math.abs(found[0].km - 0.25) < 0.01 && Math.abs(found[1].km - 0.4) < 0.01)
      for (const x of found) {
        assert.ok(x.liveUntil > now, 'still online')
        assert.ok(x.liveUntil - now <= PRESENCE_MS + 50, 'never later than the real expiry')
      }
      assert.equal(await app.redis.zscore(k.geo, a.id), null, 'the stale point was removed')
      assert.deepEqual((await candidates(deps, shop, 7)).map(x => x.id), [b.id, c.id, d.id], 'a wider radius')
    })

    await t.test('a rider silent past the presence window goes offline by itself', async () => {
      await report(e, north(50))
      assert.equal((await candidates(deps, shop))[0].id, e.id)
      await app.redis.pexpire(k.live(e.id), 30) // same mechanism as 60 s of silence, shortened
      await sleep(80)
      assert.equal(await lastLocation(deps, e.id), null)
      assert.ok(!(await candidates(deps, shop)).some(x => x.id === e.id))
      assert.equal((await report(e, north(50))).status, 200, 'the next ping brings the rider back')
      assert.equal((await candidates(deps, shop))[0].id, e.id)
    })

    await t.test('cleanup is atomic: a rider whose presence returned is never removed', async () => {
      await ping(deps, f.id, north(700))
      assert.equal(await dropStale(deps, [f.id]), 0, 'live key present: kept')
      await app.redis.del(k.live(f.id))
      await app.redis.del(k.live(d.id))
      assert.equal(await sweepStale(deps, 2), 2, 'the sweep removes exactly the silent riders')
      assert.equal(await app.redis.zscore(k.geo, f.id), null)
      assert.notEqual(await app.redis.zscore(k.geo, b.id), null)
    })

    await t.test('50 riders pinging at once all land', async () => {
      const { body: fleet } = await call('POST', '/api/eval/actors', { body: { riders: 50, near: shop } })
      const results = await Promise.all(fleet.riders.map((r, i) => report(r, north(1000 + i * 10))))
      assert.ok(results.every(r => r.status === 200))
      const all = await candidates(deps, shop)
      assert.ok(fleet.riders.every(r => all.some(x => x.id === r.id)))
    })

    await t.test('a failed Redis write is a retryable 503, and the next ping recovers', async () => {
      app.redis.disconnect()
      try {
        const res = await report(b, north(250))
        assert.equal(res.status, 503)
        assert.equal(res.body.error.code, 'location_unavailable')
        assert.equal(res.headers.get('retry-after'), '1')
      } finally {
        await app.redis.connect()
      }
      assert.equal((await report(b, north(250))).status, 200)
    })
  } finally {
    await app.close()
  }
})
