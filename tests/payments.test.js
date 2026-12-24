// Day 2 payment webhook: signature over raw bytes, replay protection, amount checks, atomicity.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { startApp, http, signature, paymentEvent, deliver } from './helpers.js'
import { signatureError } from '../src/payments.js'

const SECRET = 'whsec_aiopen_r2_test'

test('signatureError accepts only the exact bytes, the right key and a fresh timestamp', () => {
  const now = 1_766_563_200
  const raw = Buffer.from(paymentEvent(randomUUID(), 250))
  const sign = (t, key = SECRET, body = raw) => signature(key, body.toString(), t)

  assert.equal(signatureError(raw, sign(now), SECRET, now), null)
  assert.equal(signatureError(raw, sign(now).toUpperCase().replace('T=', 't=').replace('V1=', 'v1='), SECRET, now), null,
    'hex digits are case-insensitive')
  assert.equal(signatureError(raw, sign(now - 300), SECRET, now), null, '300 s old is still inside the window')
  assert.equal(signatureError(raw, sign(now - 301), SECRET, now), 'outside_tolerance')
  assert.equal(signatureError(raw, sign(now + 301), SECRET, now), 'outside_tolerance', 'a future timestamp too')
  assert.equal(signatureError(Buffer.concat([raw, Buffer.from(' ')]), sign(now), SECRET, now), 'mismatch', 'one extra byte')
  assert.equal(signatureError(raw, sign(now, 'whsec_someone_else'), SECRET, now), 'mismatch', 'another key')
  const forgedTime = sign(now).replace(`t=${now}`, `t=${now - 1}`)
  assert.equal(signatureError(raw, forgedTime, SECRET, now), 'mismatch', 'the timestamp is part of the signed text')
  for (const header of [undefined, '', 't=1', 'v1=' + 'a'.repeat(64), `t=${now},v1=${'a'.repeat(63)}`,
    `t=${now},v1=${'g'.repeat(64)}`, `t=${now};v1=${'a'.repeat(64)}`, `${sign(now)},v0=${'a'.repeat(64)}`]) {
    assert.equal(signatureError(raw, header, SECRET, now), 'malformed', String(header))
  }
  assert.equal(signatureError(raw.toString(), sign(now), SECRET, now), 'malformed', 'a parsed string is not the raw bytes')
})

test('payment webhook', async t => {
  const app = await startApp({ WEBHOOK_SECRET: SECRET })
  const call = http(app.base)
  try {
    const { body: actors } = await call('POST', '/api/eval/actors', { body: { restaurants: 1, customers: 1 } })
    const { restaurants: [shop], customers: [buyer] } = actors
    const newOrder = async (total = 250) => (await call('POST', '/api/orders', {
      token: buyer.token, body: { restaurant_id: shop.id, total }, headers: { 'Idempotency-Key': randomUUID() },
    })).body
    const signed = raw => ({ 'X-Signature': signature(SECRET, raw) })
    const count = async (sql, id) => (await app.pool.query(sql, [id])).rows[0].n
    const payments = id => count('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', id)
    const paymentEvents = id => count("SELECT count(*)::int AS n FROM events WHERE order_id = $1 AND kind = 'payment'", id)

    await t.test('forged, tampered or stale deliveries get 401 and change nothing', async () => {
      const order = await newOrder()
      const raw = paymentEvent(order.id, 250)
      const now = Math.floor(Date.now() / 1000)
      const attempts = {
        'one byte appended after signing': [raw + ' ', signed(raw)],
        'signed with a different key': [raw, { 'X-Signature': signature('whsec_not_ours', raw) }],
        'signed 6 minutes ago': [raw, { 'X-Signature': signature(SECRET, raw, now - 360) }],
        'no signature header': [raw, {}],
        'a bearer token instead of a signature': [raw, { Authorization: 'Bearer ' + buyer.token }],
      }
      for (const [label, [body, headers]] of Object.entries(attempts)) {
        const res = await deliver(app.base, body, headers)
        assert.equal(res.status, 401, label)
        assert.equal(res.body.error.code, 'invalid_signature', label)
      }
      assert.equal(await payments(order.id), 0)
      assert.equal((await call('GET', '/api/orders/' + order.id, { token: buyer.token })).body.paid, false)
    })

    await t.test('a valid payment marks the order paid and leaves it PLACED; a replay is 409', async () => {
      const order = await newOrder()
      const raw = paymentEvent(order.id, 250)
      const first = await deliver(app.base, raw, signed(raw))
      assert.equal(first.status, 200)
      assert.equal(first.body.handled, true)
      assert.equal(first.body.order_id, order.id)

      const view = (await call('GET', '/api/orders/' + order.id, { token: buyer.token })).body
      assert.equal(view.status, 'PLACED', 'payment does not accept the order: the restaurant does')
      assert.equal(view.paid, true)
      assert.equal(view.paid_at, first.body.paid_at)
      const { rows: [row] } = await app.pool.query('SELECT amount_paise FROM payments WHERE order_id = $1', [order.id])
      assert.equal(row.amount_paise, '25000')

      const replay = await deliver(app.base, raw, signed(raw))
      assert.equal(replay.status, 409, 'the same event again')
      assert.equal(replay.body.error.code, 'duplicate_event')
      const second = paymentEvent(order.id, 250) // a different event ID for the same order
      const again = await deliver(app.base, second, signed(second))
      assert.equal(again.status, 409)
      assert.equal(again.body.error.code, 'already_paid')
      assert.equal(await payments(order.id), 1)
      assert.equal(await paymentEvents(order.id), 1)
    })

    await t.test('a wrong amount is 409 and does not use up the order', async () => {
      const order = await newOrder(250)
      for (const amount of [249, 250.01, 2500]) {
        const raw = paymentEvent(order.id, amount)
        const res = await deliver(app.base, raw, signed(raw))
        assert.equal(res.status, 409, String(amount))
        assert.equal(res.body.error.code, 'amount_mismatch')
      }
      assert.equal(await payments(order.id), 0)
      const raw = paymentEvent(order.id, 250.0)
      assert.equal((await deliver(app.base, raw, signed(raw))).status, 200)
    })

    await t.test('eight concurrent deliveries of one event: one 200, seven 409', async () => {
      const order = await newOrder()
      const raw = paymentEvent(order.id, 250)
      const results = await Promise.all(Array.from({ length: 8 }, () => deliver(app.base, raw, signed(raw))))
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409])
      assert.equal(await payments(order.id), 1)
      assert.equal(await paymentEvents(order.id), 1)
    })

    await t.test('an event ID already used for one order cannot pay another', async () => {
      const [a, b] = [await newOrder(), await newOrder()]
      const id = 'evt_' + randomUUID()
      const forA = paymentEvent(a.id, 250, id)
      const forB = paymentEvent(b.id, 250, id)
      assert.equal((await deliver(app.base, forA, signed(forA))).status, 200)
      const res = await deliver(app.base, forB, signed(forB))
      assert.equal(res.status, 409)
      assert.equal(res.body.error.code, 'duplicate_event')
      assert.equal(await payments(b.id), 0)
    })

    await t.test('signed but unusable bodies: 400, 404, 422, or acknowledged and ignored', async () => {
      const order = await newOrder()
      const cases = [
        ['not JSON', '{"id":"evt_1",', 400, 'bad_json'],
        ['unknown order', paymentEvent(randomUUID(), 250), 404, 'not_found'],
        ['order id is not a uuid', paymentEvent('O1', 250), 422, 'validation_error'],
        ['three decimals', paymentEvent(order.id, 249.999), 422, 'validation_error'],
        ['amount as a string', JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: order.id, amount: '250' } }), 422, 'validation_error'],
        ['missing event id', JSON.stringify({ type: 'payment.succeeded', data: { order_id: order.id, amount: 250 } }), 422, 'validation_error'],
        ['body is an array', '[]', 422, 'validation_error'],
      ]
      for (const [label, raw, status, code] of cases) {
        const res = await deliver(app.base, raw, signed(raw))
        assert.equal(res.status, status, label)
        assert.equal(res.body.error.code, code, label)
      }
      const other = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.failed', data: { order_id: order.id } })
      const ignored = await deliver(app.base, other, signed(other))
      assert.equal(ignored.status, 200, 'a provider would retry a non-2xx forever')
      assert.deepEqual(ignored.body, { received: true, handled: false })
      assert.equal(await payments(order.id), 0)
    })

    await t.test('compressed or oversized bodies are refused before any verification', async () => {
      const order = await newOrder()
      const raw = paymentEvent(order.id, 250)
      const zipped = await fetch(app.base + '/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', ...signed(raw) },
        body: gzipSync(raw),
      })
      assert.equal(zipped.status, 415)
      const big = JSON.stringify({ id: 'evt_big', type: 'payment.succeeded', pad: 'x'.repeat(70_000) })
      assert.equal((await deliver(app.base, big, signed(big))).status, 413)
      assert.equal(await payments(order.id), 0)
    })

    await t.test('a failure inside the transaction leaves no payment, so the provider can retry', async () => {
      const order = await newOrder()
      // Inject a failure AFTER the payments INSERT, at the UPDATE of paid_at (workbook p. 8).
      await app.pool.query(`
        CREATE FUNCTION injected_failure() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'injected test failure (expected in this test)'; END $$;
        CREATE TRIGGER injected BEFORE UPDATE OF paid_at ON orders
          FOR EACH ROW EXECUTE FUNCTION injected_failure();`)
      const raw = paymentEvent(order.id, 250)
      try {
        assert.equal((await deliver(app.base, raw, signed(raw))).status, 500)
      } finally {
        await app.pool.query('DROP TRIGGER injected ON orders; DROP FUNCTION injected_failure()')
      }
      assert.equal(await payments(order.id), 0, 'the INSERT was rolled back with the failed UPDATE')
      assert.equal(await paymentEvents(order.id), 0)
      const retry = await deliver(app.base, raw, signed(raw))
      assert.equal(retry.status, 200, 'the same event ID succeeds on retry: it was never recorded')
    })

    await t.test('a recorded payment wakes tracking streams after commit', async () => {
      const order = await newOrder()
      const listener = app.redis.duplicate()
      try {
        await listener.subscribe(app.config.ns + '.orders')
        const message = once(listener, 'message')
        const raw = paymentEvent(order.id, 250)
        assert.equal((await deliver(app.base, raw, signed(raw))).status, 200)
        assert.deepEqual(await message, [app.config.ns + '.orders', order.id])
      } finally {
        listener.disconnect()
      }
    })
  } finally {
    await app.close()
  }
})
