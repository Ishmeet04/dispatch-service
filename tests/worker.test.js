// The background path end to end: READY -> outbox row -> relay -> BullMQ -> match() -> offer,
// with the real relay and BullMQ worker running in this process (worker.js runs the same code
// as its own process). Nothing here calls match() or expire() directly.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startApp, http, world, north, ping, readyOrder, eventually } from './helpers.js'
import { startJobs } from '../src/jobs.js'
import { claim } from '../src/relay.js'

test('background dispatch', async t => {
  const app = await startApp()
  const call = http(app.base)
  const deps = { pool: app.pool, redis: app.redis, config: app.config }
  const rows = async (sql, params) => (await app.pool.query(sql, params)).rows
  const inboxOf = async rider =>
    (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers
  const offerFor = (rider, orderId, what) =>
    eventually(async () => (await inboxOf(rider)).find(o => o.order_id === orderId), { what })
  let jobs

  try {
    await t.test('/ready reports a missing worker until one is running', async () => {
      const before = await call('GET', '/ready')
      assert.equal(before.status, 503)
      assert.equal(before.body.checks.worker, 'missing')
      jobs = startJobs(deps, { relayEvery: 50 })
      const after = await eventually(async () => {
        const res = await call('GET', '/ready')
        return res.status === 200 && res.body
      }, { what: 'the heartbeat' })
      assert.deepEqual(after.checks, { database: 'ok', redis: 'ok', worker: 'ok' })
      assert.deepEqual(after.dispatch, { overdue_tasks: 0, oldest_overdue_seconds: 0 })
    })

    await t.test('a READY order reaches the nearest rider with no request calling match()', async () => {
      const w = await world(app, { riders: 2 })
      const [a, b] = w.riders
      await ping(app, a, north(w.near, 100))
      await ping(app, b, north(w.near, 500))
      const started = Date.now()
      const id = await readyOrder(app, w)
      const offer = await offerFor(a, id, 'the offer')
      assert.ok(Date.now() - started < 3000, 'offered within seconds')
      assert.deepEqual(await inboxOf(b), [])
      const taken = await call('POST', `/api/riders/${a.id}/offers/${offer.offer_id}/accept`, { token: a.token })
      assert.equal(taken.status, 200)
      assert.equal(taken.body.rider_id, a.id)
    })

    await t.test('an ignored offer expires and moves to the next rider', async () => {
      const w = await world(app, { riders: 2 })
      const [a, b] = w.riders
      await ping(app, a, north(w.near, 100))
      await ping(app, b, north(w.near, 300))
      const id = await readyOrder(app, w)
      const first = await offerFor(a, id, "A's offer")
      // Pretend 31 seconds passed: the deadline moves into the past and the expiry task is
      // handed back to the relay, which queues it again with no delay.
      await rows(`UPDATE offers SET created_at = clock_timestamp() - interval '31 seconds',
                  expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [first.offer_id])
      await rows(`UPDATE dispatch_tasks t SET due_at = f.expires_at, lease_until = '-infinity'
                  FROM offers f WHERE f.id = $1 AND t.offer_id = f.id`, [first.offer_id])
      const second = await offerFor(b, id, "B's offer after expiry")
      assert.notEqual(second.offer_id, first.offer_id)
      assert.deepEqual(await inboxOf(a), [])
      const late = await call('POST', `/api/riders/${a.id}/offers/${first.offer_id}/accept`, { token: a.token })
      assert.equal(late.status, 409)
      assert.equal(late.body.error.code, 'offer_expired')
    })

    await t.test('a task claimed by a crashed relay is recovered when its lease runs out', async () => {
      await jobs.close() // no relay running while we arrange the crash
      jobs = undefined
      const w = await world(app, { riders: 1 })
      const [a] = w.riders
      await ping(app, a, north(w.near, 100))
      const id = await readyOrder(app, w)
      // A relay claims the task (lease: due time + 5 s), then dies before publishing it.
      const claimed = (await claim(app.pool)).find(task => task.order_id === id)
      assert.ok(claimed, 'the crashed relay claimed it')
      jobs = startJobs(deps, { relayEvery: 50 })
      await new Promise(resolve => setTimeout(resolve, 600))
      assert.deepEqual(await inboxOf(a), [], 'the lease still protects the claim')
      // Instead of waiting 5 s, end the lease now. The live relay claims the SAME revision.
      const [task] = await rows('SELECT rev FROM dispatch_tasks WHERE order_id = $1', [id])
      assert.equal(task.rev, claimed.rev)
      await rows("UPDATE dispatch_tasks SET lease_until = clock_timestamp() - interval '1 ms' WHERE order_id = $1", [id])
      await offerFor(a, id, 'the recovered offer')
    })
  } finally {
    await jobs?.close()
    await app.close()
  }
})
