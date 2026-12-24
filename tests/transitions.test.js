// Day 2 order lifecycle: the transition table, cancellation windows, the READY outbox row,
// offer cleanup, concurrency and the rollback exercise from workbook p. 13.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { startApp, http, pay } from './helpers.js'
import { issue } from '../src/auth.js'
import { transitionError } from '../src/orders.js'

test('transitionError encodes the whole rulebook (legal move, then role, then guards)', () => {
  const R = randomUUID()
  const cases = [
    // role          from         to           order facts            expected
    ['restaurant', 'PLACED', 'ACCEPTED', { paid: true }, null],
    ['restaurant', 'PLACED', 'ACCEPTED', { paid: false }, '409 payment_required'],
    ['admin', 'PLACED', 'ACCEPTED', { paid: false }, '409 payment_required'],
    ['admin', 'PLACED', 'ACCEPTED', { paid: true }, null],
    ['customer', 'PLACED', 'ACCEPTED', { paid: true }, '403 forbidden'],
    ['restaurant', 'PLACED', 'READY', { paid: true }, '409 illegal_transition'],
    ['restaurant', 'ACCEPTED', 'READY', {}, null],
    ['rider', 'ACCEPTED', 'READY', {}, '403 forbidden'],
    ['restaurant', 'ACCEPTED', 'ACCEPTED', {}, '409 illegal_transition'],
    ['restaurant', 'ACCEPTED', 'PLACED', {}, '409 illegal_transition'],
    ['rider', 'READY', 'PICKED_UP', { rider_id: R }, null],
    ['admin', 'READY', 'PICKED_UP', { rider_id: null }, '409 rider_not_assigned'],
    ['restaurant', 'READY', 'PICKED_UP', { rider_id: R }, '403 forbidden'],
    ['rider', 'READY', 'DELIVERED', { rider_id: R }, '409 illegal_transition'],
    ['rider', 'PICKED_UP', 'DELIVERED', { rider_id: R }, null],
    ['customer', 'PLACED', 'CANCELLED', {}, null],
    ['restaurant', 'ACCEPTED', 'CANCELLED', {}, null],
    ['rider', 'ACCEPTED', 'CANCELLED', {}, '403 forbidden'],
    ['customer', 'READY', 'CANCELLED', {}, '403 forbidden'],
    ['restaurant', 'READY', 'CANCELLED', {}, null],
    ['admin', 'READY', 'CANCELLED', {}, null],
    ['restaurant', 'PICKED_UP', 'CANCELLED', {}, '409 illegal_transition'],
    ['admin', 'DELIVERED', 'CANCELLED', {}, '409 illegal_transition'],
    ['admin', 'CANCELLED', 'ACCEPTED', { paid: true }, '409 illegal_transition'],
  ]
  for (const [role, status, target, facts, expected] of cases) {
    const err = transitionError({ id: randomUUID(), role }, { status, paid: false, rider_id: null, ...facts }, target)
    assert.equal(err && `${err.status} ${err.code}`, expected, `${role}: ${status} -> ${target}`)
    if (err) assert.ok(err.message.length > 10, 'every refusal explains itself')
  }
})

test('order lifecycle', async t => {
  const app = await startApp()
  const call = http(app.base)
  try {
    const near = { lat: 30.765, lng: 76.782 }
    const { body: actors } = await call('POST', '/api/eval/actors', {
      body: { riders: 2, restaurants: 2, customers: 2, near, rider_capacity: 2 },
    })
    const { riders: [rider, otherRider], restaurants: [shop, otherShop], customers: [buyer, otherBuyer] } = actors
    const admin = { token: issue(randomUUID(), 'admin', app.config.jwtSecret) }

    const newOrder = async () => (await call('POST', '/api/orders', {
      token: buyer.token, body: { restaurant_id: shop.id, total: 250 }, headers: { 'Idempotency-Key': randomUUID() },
    })).body
    const paidOrder = async () => {
      const order = await newOrder()
      assert.equal((await pay(app, order.id, 250)).status, 200)
      return order
    }
    const move = (actor, id, status) => call('POST', `/api/orders/${id}/status`, { token: actor.token, body: { status } })
    const expectMove = async (actor, id, status, expected, code) => {
      const res = await move(actor, id, status)
      assert.equal(res.status, expected, `${status}: ${JSON.stringify(res.body)}`)
      if (code) assert.equal(res.body.error.code, code)
      return res.body
    }
    const q = async (sql, ...args) => (await app.pool.query(sql, args)).rows
    const task = async id => (await q('SELECT kind, offer_id, due_at, clock_timestamp() AS now FROM dispatch_tasks WHERE order_id = $1', id))[0]
    const history = async id => (await q('SELECT kind, status, rider_id FROM events WHERE order_id = $1 ORDER BY seq', id))
    // Until Day 3's dispatch exists, write the rows the worker and the accept endpoint will write.
    const invite = async (orderId, riderId, slot = 1) => {
      const [f] = await q(`INSERT INTO offers (order_id, rider_id, rider_capacity, slot, created_at, expires_at)
        VALUES ($1, $2, 2, $3, clock_timestamp(), clock_timestamp() + interval '30 seconds') RETURNING id`, orderId, riderId, slot)
      await q(`UPDATE dispatch_tasks SET rev = gen_random_uuid(), kind = 'expire', offer_id = $2,
        due_at = (SELECT expires_at FROM offers WHERE id = $2) WHERE order_id = $1`, orderId, f.id)
      return f.id
    }
    const accept = async (orderId, offerId) => {
      await q("UPDATE offers SET state = 'ACCEPTED', accepted_at = clock_timestamp() WHERE id = $1", offerId)
      await q('DELETE FROM dispatch_tasks WHERE order_id = $1', orderId)
    }

    await t.test('the check 4 path: no acceptance before payment, no skipped states', async () => {
      const order = await newOrder()
      await expectMove(shop, order.id, 'ACCEPTED', 409, 'payment_required')
      await expectMove(shop, order.id, 'READY', 409, 'illegal_transition')
      assert.equal((await pay(app, order.id, 250)).status, 200)
      const accepted = await expectMove(shop, order.id, 'ACCEPTED', 200)
      assert.equal(accepted.status, 'ACCEPTED')
      assert.equal(await task(order.id), undefined, 'no dispatch work before the food is READY')

      const ready = await expectMove(shop, order.id, 'READY', 200)
      assert.equal(ready.status, 'READY')
      assert.equal(ready.rider_id, null, 'READY is not an assignment')
      const pending = await task(order.id)
      assert.equal(pending.kind, 'match')
      assert.equal(pending.offer_id, null)
      assert.ok(pending.due_at <= pending.now, 'the match task is due immediately')

      await expectMove(shop, order.id, 'CANCELLED', 200)
      assert.equal(await task(order.id), undefined, 'cancellation removes pending work')
      assert.deepEqual((await history(order.id)).map(e => `${e.kind}:${e.status}`),
        ['status:PLACED', 'payment:PLACED', 'status:ACCEPTED', 'status:READY', 'status:CANCELLED'])
      const view = (await call('GET', '/api/orders/' + order.id, { token: buyer.token })).body
      assert.equal(view.status, 'CANCELLED')
      assert.ok(Date.parse(view.updated_at) >= Date.parse(view.paid_at))
    })

    await t.test('ownership comes first, then legality, then role', async () => {
      const order = await paidOrder()
      await expectMove(otherShop, order.id, 'ACCEPTED', 403, 'forbidden') // not their order
      await expectMove(otherBuyer, order.id, 'CANCELLED', 403, 'forbidden')
      await expectMove(rider, order.id, 'ACCEPTED', 403, 'forbidden') // not assigned to it
      await expectMove(buyer, order.id, 'ACCEPTED', 403, 'forbidden') // legal move, wrong role
      await expectMove(buyer, order.id, 'DELIVERED', 409, 'illegal_transition')
      await expectMove(admin, order.id, 'ACCEPTED', 200) // admins pass the same guards
      await expectMove(admin, order.id, 'ACCEPTED', 409, 'illegal_transition') // a repeat is not a no-op
      assert.equal((await call('POST', `/api/orders/${order.id}/status`, { body: { status: 'READY' } })).status, 401)
    })

    await t.test('cancellation windows', async () => {
      const unpaid = await newOrder()
      await expectMove(buyer, unpaid.id, 'CANCELLED', 200)
      const late = await pay(app, unpaid.id, 250)
      assert.equal(late.status, 409, 'a payment cannot revive a cancelled order')
      assert.equal(late.body.error.code, 'order_not_payable')

      const accepted = await paidOrder()
      await expectMove(shop, accepted.id, 'ACCEPTED', 200)
      await expectMove(buyer, accepted.id, 'CANCELLED', 200)

      const ready = await paidOrder()
      await expectMove(shop, ready.id, 'ACCEPTED', 200)
      await expectMove(shop, ready.id, 'READY', 200)
      await expectMove(buyer, ready.id, 'CANCELLED', 403, 'forbidden') // the food is made
      await expectMove(admin, ready.id, 'CANCELLED', 200)
      await expectMove(shop, ready.id, 'CANCELLED', 409, 'illegal_transition') // terminal
      await expectMove(admin, ready.id, 'READY', 409, 'illegal_transition')
    })

    await t.test('cancelling a READY order closes the live offer and frees the slot', async () => {
      const order = await paidOrder()
      await expectMove(shop, order.id, 'ACCEPTED', 200)
      await expectMove(shop, order.id, 'READY', 200)
      const offerId = await invite(order.id, rider.id)
      assert.equal((await task(order.id)).kind, 'expire')
      await expectMove(shop, order.id, 'CANCELLED', 200)
      const [offer] = await q('SELECT state FROM offers WHERE id = $1', offerId)
      assert.equal(offer.state, 'CANCELLED')
      assert.equal(await task(order.id), undefined)
      const live = await q("SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND state IN ('OPEN','ACCEPTED')", rider.id)
      assert.equal(live[0].n, 0, 'the rider slot is free again')
    })

    await t.test('pickup and delivery belong to the rider who accepted', async () => {
      const order = await paidOrder()
      await expectMove(shop, order.id, 'ACCEPTED', 200)
      await expectMove(shop, order.id, 'READY', 200)
      const offerId = await invite(order.id, rider.id)
      await expectMove(rider, order.id, 'PICKED_UP', 403, 'forbidden') // invited is not assigned
      await expectMove(admin, order.id, 'PICKED_UP', 409, 'rider_not_assigned')

      await accept(order.id, offerId)
      await expectMove(otherRider, order.id, 'PICKED_UP', 403, 'forbidden')
      const picked = await expectMove(rider, order.id, 'PICKED_UP', 200)
      assert.equal(picked.rider_id, rider.id)
      await expectMove(shop, order.id, 'CANCELLED', 409, 'illegal_transition') // food is on the road
      await expectMove(buyer, order.id, 'DELIVERED', 403, 'forbidden')

      const delivered = await expectMove(rider, order.id, 'DELIVERED', 200)
      assert.equal(delivered.status, 'DELIVERED')
      assert.equal(delivered.rider_id, rider.id, 'the delivery history keeps the rider')
      const [offer] = await q('SELECT state FROM offers WHERE id = $1', offerId)
      assert.equal(offer.state, 'FINISHED', 'FINISHED frees the slot but keeps the record')
      const steps = (await history(order.id)).filter(e => e.status === 'PICKED_UP' || e.status === 'DELIVERED')
      assert.deepEqual(steps.map(e => e.rider_id), [rider.id, rider.id])
      assert.equal((await call('GET', '/api/orders/' + order.id, { token: rider.token })).status, 200)
      await expectMove(rider, order.id, 'CANCELLED', 409, 'illegal_transition')
    })

    await t.test('eight concurrent READY taps: one 200, one task, one event', async () => {
      const order = await paidOrder()
      await expectMove(shop, order.id, 'ACCEPTED', 200)
      const taps = await Promise.all(Array.from({ length: 8 }, () => move(shop, order.id, 'READY')))
      assert.deepEqual(taps.map(r => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409])
      assert.equal((await q('SELECT count(*)::int AS n FROM dispatch_tasks WHERE order_id = $1', order.id))[0].n, 1)
      assert.equal((await history(order.id)).filter(e => e.status === 'READY').length, 1)
    })

    await t.test('rollback exercise: a failed task insert leaves the order ACCEPTED', async () => {
      const order = await paidOrder()
      await expectMove(shop, order.id, 'ACCEPTED', 200)
      await q(`CREATE FUNCTION injected_failure() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'injected test failure (expected in this test)'; END $$`)
      await q(`CREATE TRIGGER injected BEFORE INSERT ON dispatch_tasks
          FOR EACH ROW EXECUTE FUNCTION injected_failure()`)
      try {
        assert.equal((await move(shop, order.id, 'READY')).status, 500)
      } finally {
        await q('DROP TRIGGER injected ON dispatch_tasks')
        await q('DROP FUNCTION injected_failure()')
      }
      const view = (await call('GET', '/api/orders/' + order.id, { token: shop.token })).body
      assert.equal(view.status, 'ACCEPTED', 'the status UPDATE rolled back with the failed INSERT')
      assert.equal((await history(order.id)).some(e => e.status === 'READY'), false)
      assert.equal(await task(order.id), undefined)
      await expectMove(shop, order.id, 'READY', 200)
    })

    await t.test('the database itself refuses an unpaid order past PLACED', async () => {
      const order = await newOrder()
      await assert.rejects(q("UPDATE orders SET status = 'ACCEPTED' WHERE id = $1", order.id),
        { code: '23514', constraint: 'orders_check' })
    })

    await t.test('bad input: unknown status 422, bad id 404, missing order 404', async () => {
      const order = await paidOrder()
      for (const body of [{ status: 'FLYING' }, { status: 'ready' }, {}, { status: null }, []]) {
        const res = await call('POST', `/api/orders/${order.id}/status`, { token: shop.token, body })
        assert.equal(res.status, 422, JSON.stringify(body))
        assert.equal(res.body.error.code, 'validation_error')
      }
      assert.equal((await move(shop, 'not-a-uuid', 'ACCEPTED')).status, 404)
      assert.equal((await move(shop, randomUUID(), 'ACCEPTED')).status, 404)
    })

    await t.test('every committed change wakes tracking', async () => {
      const order = await paidOrder()
      const listener = app.redis.duplicate()
      try {
        await listener.subscribe(app.config.ns + '.orders')
        const message = once(listener, 'message')
        await expectMove(shop, order.id, 'ACCEPTED', 200)
        assert.deepEqual(await message, [app.config.ns + '.orders', order.id])
      } finally {
        listener.disconnect()
      }
    })
  } finally {
    await app.close()
  }
})
