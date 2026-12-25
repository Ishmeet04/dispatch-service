// Dispatch rules, called directly without the queue, so the test controls every ordering:
// nearest eligible rider, one offer per order, slots never exceeded, the database clock
// decides a late tap, and expiry moves the order on to the next rider.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { startApp, http, world, north, ping, liveKey, readyOrder } from './helpers.js'
import { match, expire, offerTo } from '../src/dispatch.js'

test('dispatch rules', async t => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const rows = async (sql, params) => (await app.pool.query(sql, params)).rows
  const task = async id => (await rows(
    `SELECT rev, kind, offer_id, lease_until = '-infinity' AS fresh,
            extract(epoch FROM due_at - clock_timestamp())::float8 AS due_in
     FROM dispatch_tasks WHERE order_id = $1`, [id]))[0]
  const offers = id => rows('SELECT * FROM offers WHERE order_id = $1 ORDER BY created_at', [id])
  const events = id => rows('SELECT kind, rider_id FROM events WHERE order_id = $1 ORDER BY seq', [id])
  const runMatch = async id => match(deps, { orderId: id, rev: (await task(id)).rev })
  // As if the relay delivered the job at its due time (a retry is due a second later).
  const dueNow = id => rows('UPDATE dispatch_tasks SET due_at = clock_timestamp() WHERE order_id = $1', [id])
  const tap = (rider, offerId) =>
    call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token })
  const inboxOf = async rider =>
    (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers
  // Moves an offer's 30-second window into the past instead of waiting for it.
  const pastDeadline = async offerId => {
    await rows(`UPDATE offers SET created_at = clock_timestamp() - interval '31 seconds',
                expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [offerId])
    await rows(`UPDATE dispatch_tasks t SET due_at = f.expires_at FROM offers f
                WHERE f.id = $1 AND t.offer_id = f.id`, [offerId])
  }

  try {
    await t.test('the nearest rider who is online and has a free slot gets the offer', async () => {
      // Workbook p. 15: A is 100 m away but silent, B 250 m away but full, C 400 m away with a
      // free slot, D 6 km away, outside the 5 km radius. C is the nearest ELIGIBLE rider.
      const w = await world(app, { riders: 4, capacity: 1 })
      const [a, b, c, d] = w.riders
      await ping(app, b, north(w.near, 250)) // B fills its only slot with an earlier order
      const earlier = await readyOrder(app, w)
      const first = await runMatch(earlier)
      assert.equal(first.riderId, b.id)
      assert.equal((await tap(b, first.offerId)).status, 200)

      await ping(app, a, north(w.near, 100))
      await app.redis.del(liveKey(app, a)) // as if A had been silent for 60 s
      await ping(app, c, north(w.near, 400))
      await ping(app, d, north(w.near, 6000))
      const id = await readyOrder(app, w)
      const before = await task(id)
      const result = await match(deps, { orderId: id, rev: before.rev })
      assert.equal(result.outcome, 'offered')
      assert.equal(result.riderId, c.id)

      const [offer] = await offers(id)
      assert.equal(offer.state, 'OPEN')
      assert.equal(offer.slot, 1)
      assert.equal(offer.expires_at - offer.created_at, 30_000)
      const armed = await task(id)
      assert.equal(armed.kind, 'expire')
      assert.equal(armed.offer_id, offer.id)
      assert.notEqual(armed.rev, before.rev, 'a fresh revision makes the old match job stale')
      assert.ok(armed.fresh, 'the relay can queue the expiry job at once')
      const [same] = await rows(
        'SELECT t.due_at = f.expires_at AS ok FROM dispatch_tasks t JOIN offers f ON f.id = t.offer_id WHERE t.order_id = $1', [id])
      assert.equal(same.ok, true, 'the expiry job is due at the exact offer deadline')

      assert.deepEqual((await inboxOf(c)).map(o => o.order_id), [id])
      for (const rider of [a, b, d]) assert.deepEqual(await inboxOf(rider), [])
      assert.deepEqual((await events(id)).filter(e => e.kind === 'offered').map(e => e.rider_id), [c.id])
    })

    await t.test('a repeated or stale job changes nothing', async () => {
      const w = await world(app, { riders: 1 })
      await ping(app, w.riders[0], north(w.near, 100))
      const id = await readyOrder(app, w)
      const { rev } = await task(id)
      assert.equal((await match(deps, { orderId: id, rev: randomUUID() })).outcome, 'stale')
      assert.equal((await offers(id)).length, 0)
      // BullMQ may deliver the same job twice: the second copy finds a newer revision.
      const twice = await Promise.all([match(deps, { orderId: id, rev }), match(deps, { orderId: id, rev })])
      assert.deepEqual(twice.map(r => r.outcome).sort(), ['offered', 'stale'])
      assert.equal((await offers(id)).length, 1)
    })

    await t.test('nobody free: the task stays a match, due again a second later', async () => {
      const w = await world(app, { riders: 1 }) // the rider never pings: nobody is online
      const id = await readyOrder(app, w)
      const before = await task(id)
      assert.equal((await match(deps, { orderId: id, rev: before.rev })).outcome, 'waiting')
      const after = await task(id)
      assert.equal(after.kind, 'match')
      assert.notEqual(after.rev, before.rev)
      assert.ok(after.fresh)
      assert.ok(after.due_in > 0.5 && after.due_in <= 1, `due in ${after.due_in} s`)
      assert.equal((await offers(id)).length, 0)
    })

    await t.test('a job that runs before its due time hands the task back to the relay', async () => {
      const w = await world(app, { riders: 1 })
      await ping(app, w.riders[0], north(w.near, 100))
      const id = await readyOrder(app, w)
      await rows(`UPDATE dispatch_tasks SET due_at = clock_timestamp() + interval '10 seconds',
                  lease_until = clock_timestamp() + interval '15 seconds' WHERE order_id = $1`, [id])
      const before = await task(id)
      assert.equal((await match(deps, { orderId: id, rev: before.rev })).outcome, 'early')
      const after = await task(id)
      assert.equal(after.rev, before.rev)
      assert.ok(after.fresh, 'the relay re-queues it with the remaining delay')
      assert.equal((await offers(id)).length, 0)
    })

    await t.test('accept: only the invited rider, only while online, and exactly one tap wins', async () => {
      const w = await world(app, { riders: 2 })
      const [a, b] = w.riders
      await ping(app, a, north(w.near, 100))
      await ping(app, b, north(w.near, 300))
      const id = await readyOrder(app, w)
      const { offerId, riderId } = await runMatch(id)
      assert.equal(riderId, a.id)

      assert.equal((await tap(b, offerId)).status, 404, "another rider's offer looks like a missing one")
      const asA = `/api/riders/${a.id}/offers/${offerId}/accept`
      assert.equal((await call('POST', asA, { token: b.token })).status, 403)
      assert.equal((await call('POST', asA)).status, 401)
      assert.equal((await tap(a, randomUUID())).status, 404)
      assert.equal((await call('POST', `/api/riders/${a.id}/offers/not-a-uuid/accept`, { token: a.token })).status, 404)

      await app.redis.del(liveKey(app, a))
      const silent = await tap(a, offerId)
      assert.equal(silent.status, 409)
      assert.equal(silent.body.error.code, 'rider_offline')
      await ping(app, a, north(w.near, 100))

      const taps = await Promise.all(Array.from({ length: 8 }, () => tap(a, offerId)))
      assert.deepEqual(taps.map(r => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409])
      assert.ok(taps.filter(r => r.status === 409).every(r => r.body.error.code === 'offer_closed'))
      const won = taps.find(r => r.status === 200).body
      assert.equal(won.rider_id, a.id)
      assert.equal(won.status, 'READY', 'accepting is separate from collecting the food')

      assert.equal(await task(id), undefined, 'the expiry task is gone')
      assert.deepEqual((await events(id)).filter(e => e.kind === 'assignment').map(e => e.rider_id), [a.id])
      assert.deepEqual(await inboxOf(a), [])
      assert.equal((await call('GET', `/api/orders/${id}`, { token: w.customers[0].token })).body.rider_id, a.id)
      assert.equal((await call('GET', `/api/orders/${id}`, { token: a.token })).status, 200, 'the assigned rider may read it')
      assert.equal((await call('GET', `/api/orders/${id}`, { token: b.token })).status, 403)
    })

    await t.test('a tap at the deadline is refused while the offer still says OPEN', async () => {
      const w = await world(app, { riders: 1 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const id = await readyOrder(app, w)
      const { offerId } = await runMatch(id)
      // The deadline is now: no worker has expired the offer, but the database clock decides.
      await rows(`UPDATE offers SET created_at = clock_timestamp() - interval '30 seconds',
                  expires_at = clock_timestamp() WHERE id = $1`, [offerId])
      const late = await tap(a, offerId)
      assert.equal(late.status, 409)
      assert.equal(late.body.error.code, 'offer_expired')
      const [offer] = await offers(id)
      assert.equal(offer.state, 'OPEN')
      assert.equal(offer.accepted_at, null)
    })

    await t.test('expiry moves the order to the next rider; the first one cools down', async () => {
      const w = await world(app, { riders: 2 })
      const [a, b] = w.riders
      await ping(app, a, north(w.near, 100))
      await ping(app, b, north(w.near, 300))
      const id = await readyOrder(app, w)
      const first = await runMatch(id)
      assert.equal(first.riderId, a.id)
      const armed = await task(id)

      // A timer that fires before the database deadline changes nothing but the lease.
      assert.equal((await expire(deps, { orderId: id, rev: armed.rev })).outcome, 'early')
      assert.equal((await offers(id))[0].state, 'OPEN')

      await pastDeadline(first.offerId)
      assert.equal((await expire(deps, { orderId: id, rev: randomUUID() })).outcome, 'stale')
      assert.equal((await expire(deps, { orderId: id, rev: armed.rev })).outcome, 'expired')
      assert.equal((await offers(id))[0].state, 'EXPIRED', 'kept as history')
      const rematch = await task(id)
      assert.equal(rematch.kind, 'match')
      assert.equal(rematch.offer_id, null)
      assert.notEqual(rematch.rev, armed.rev)
      assert.ok(rematch.fresh && rematch.due_in <= 0, 'due immediately')
      assert.equal((await expire(deps, { orderId: id, rev: armed.rev })).outcome, 'stale', 'a repeat is harmless')

      const late = await tap(a, first.offerId)
      assert.equal(late.status, 409)
      assert.equal(late.body.error.code, 'offer_expired')

      // A is still closer, but cools down on this order for 60 s, so B gets the new offer.
      const second = await runMatch(id)
      assert.equal(second.riderId, b.id)
      assert.notEqual(second.offerId, first.offerId)
      assert.deepEqual((await events(id)).map(e => e.kind).slice(-3), ['offered', 'expired', 'offered'])
    })

    await t.test('cancelling a READY order withdraws the offer and leaves queued jobs nothing to do', async () => {
      const w = await world(app, { riders: 1 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const id = await readyOrder(app, w)
      const matchRev = (await task(id)).rev
      const { offerId } = await match(deps, { orderId: id, rev: matchRev })
      const expiryRev = (await task(id)).rev
      const cancel = await call('POST', `/api/orders/${id}/status`, {
        token: w.restaurants[0].token, body: { status: 'CANCELLED' },
      })
      assert.equal(cancel.status, 200)
      assert.equal((await offers(id))[0].state, 'CANCELLED')
      assert.equal(await task(id), undefined)
      assert.equal((await expire(deps, { orderId: id, rev: expiryRev })).outcome, 'stale')
      assert.equal((await match(deps, { orderId: id, rev: matchRev })).outcome, 'stale')
      const tapped = await tap(a, offerId)
      assert.equal(tapped.status, 409)
      assert.equal(tapped.body.error.code, 'offer_closed')
      assert.deepEqual(await inboxOf(a), [])
    })

    await t.test('a rider who goes silent between the search and the reservation is skipped', async () => {
      const w = await world(app, { riders: 1 })
      const [a] = w.riders
      const id = await readyOrder(app, w)
      // candidates() promised A was online until a moment that has now passed.
      const gone = { id: a.id, liveUntil: new Date(Date.now() - 1000) }
      assert.equal((await offerTo(deps, id, (await task(id)).rev, gone)).outcome, 'busy')
      assert.equal((await offers(id)).length, 0)
    })

    await t.test('racing jobs never give a rider more live offers than slots', async () => {
      const w = await world(app, { riders: 1, capacity: 2 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const ids = []
      for (let i = 0; i < 5; i++) ids.push(await readyOrder(app, w))
      const results = await Promise.all(ids.map(id => runMatch(id)))
      assert.deepEqual(results.map(r => r.outcome).sort(), ['offered', 'offered', 'waiting', 'waiting', 'waiting'])
      const slots = await rows(
        "SELECT slot FROM offers WHERE rider_id = $1 AND state IN ('OPEN', 'ACCEPTED') ORDER BY slot", [a.id])
      assert.deepEqual(slots.map(s => s.slot), [1, 2])
    })

    await t.test('a delivered order frees the slot for the next one', async () => {
      const w = await world(app, { riders: 1, capacity: 1 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const first = await readyOrder(app, w)
      assert.equal((await tap(a, (await runMatch(first)).offerId)).status, 200)
      const second = await readyOrder(app, w)
      assert.equal((await runMatch(second)).outcome, 'waiting', 'the only slot is taken')
      for (const status of ['PICKED_UP', 'DELIVERED']) {
        const res = await call('POST', `/api/orders/${first}/status`, { token: a.token, body: { status } })
        assert.equal(res.status, 200)
      }
      assert.equal((await offers(first))[0].state, 'FINISHED', 'history kept, slot freed')
      await dueNow(second)
      const next = await runMatch(second)
      assert.equal(next.outcome, 'offered')
      assert.equal(next.slot, 1)
    })

    await t.test("the inbox lists only the rider's own open offers", async () => {
      const w = await world(app, { riders: 2 })
      const [a, b] = w.riders
      await ping(app, a, north(w.near, 100))
      const id = await readyOrder(app, w)
      const { offerId } = await runMatch(id)
      const res = await call('GET', `/api/riders/${a.id}/offers`, { token: a.token })
      assert.equal(res.status, 200)
      assert.equal(res.body.offers.length, 1)
      const [offer] = res.body.offers
      assert.equal(offer.offer_id, offerId)
      assert.equal(offer.order_id, id)
      assert.ok(offer.seconds_left > 25 && offer.seconds_left <= 30, `${offer.seconds_left} s left`)
      assert.deepEqual(offer.pickup, w.near)
      assert.equal((await call('GET', `/api/riders/${a.id}/offers`, { token: b.token })).status, 403)
      assert.equal((await call('GET', `/api/riders/${a.id}/offers`)).status, 401)
      assert.deepEqual((await call('GET', `/api/riders/${b.id}/offers`, { token: b.token })).body, { offers: [] })
    })
  } finally {
    await app.close()
  }
})
