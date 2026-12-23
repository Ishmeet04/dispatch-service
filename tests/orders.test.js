// Day 1 integration tests: fixture, idempotent placement, validation, identity and ownership.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { startApp, http } from './helpers.js'
import { issue } from '../src/auth.js'

const near = { lat: 30.765, lng: 76.782 }

test('orders API', async t => {
  const app = await startApp()
  const call = http(app.base)
  try {
    const fixture = await call('POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 2, near, rider_capacity: 2 },
    })
    const { riders: [rider], restaurants: [shop], customers: [buyer, other] } = fixture.body
    const basket = {
      restaurant_id: shop.id,
      total: 250,
      items: [{ name: 'Paneer roll', quantity: 2, price: 125 }],
      delivery_location: { lat: 30.777, lng: 76.79 },
    }
    const place = (actor, key, body = basket) =>
      call('POST', '/api/orders', { token: actor.token, body, headers: { 'Idempotency-Key': key } })

    await t.test('fixture creates distinct actors with tokens and rider capacity', async () => {
      assert.equal(fixture.status, 200)
      assert.equal(rider.capacity, 2)
      const ids = [rider, shop, buyer, other].map(a => a.id)
      assert.equal(new Set(ids).size, 4)
      const { rows } = await app.pool.query('SELECT role, count(*)::int AS n FROM actors GROUP BY role ORDER BY role')
      assert.deepEqual(rows, [{ role: 'customer', n: 2 }, { role: 'restaurant', n: 1 }, { role: 'rider', n: 1 }])
    })

    await t.test('16 concurrent copies of one purchase create exactly one order', async () => {
      const key = 'checkout-' + randomUUID()
      const results = await Promise.all(Array.from({ length: 16 }, () => place(buyer, key)))
      const statuses = results.map(r => r.status).sort((a, b) => a - b)
      assert.deepEqual(statuses, [...Array(15).fill(200), 201])
      assert.equal(new Set(results.map(r => r.body.id)).size, 1)
      const orders = await app.pool.query(
        'SELECT count(*)::int AS n FROM orders WHERE customer_id = $1 AND idem_key = $2', [buyer.id, key])
      assert.equal(orders.rows[0].n, 1)
      const events = await app.pool.query('SELECT count(*)::int AS n FROM events WHERE order_id = $1', [results[0].body.id])
      assert.equal(events.rows[0].n, 1, 'exactly one PLACED event')
    })

    await t.test('the retry table from page 11', async () => {
      const key = 'checkout-42-' + randomUUID()
      const first = await place(buyer, key)
      assert.equal(first.status, 201)
      assert.equal(first.headers.get('location'), '/api/orders/' + first.body.id)
      assert.equal(first.body.status, 'PLACED')
      assert.equal(first.body.total, 250)
      assert.equal(first.body.paid, false)
      assert.equal(first.body.rider_id, null)

      const reordered = {
        delivery_location: { lng: 76.79, lat: 30.777 },
        items: [{ price: 125, quantity: 2, name: 'Paneer roll' }],
        total: 250.0,
        restaurant_id: shop.id.toUpperCase(),
      }
      const replay = await place(buyer, key, reordered)
      assert.equal(replay.status, 200, 'same request with keys reordered is a retry')
      assert.equal(replay.body.id, first.body.id)
      assert.equal(replay.headers.get('idempotent-replayed'), 'true')

      const changed = await place(buyer, key, { ...basket, delivery_location: { lat: 30.778, lng: 76.79 } })
      assert.equal(changed.status, 409)
      assert.equal(changed.body.error.code, 'idempotency_conflict')

      const otherCustomer = await place(other, key)
      assert.equal(otherCustomer.status, 201, 'keys are scoped to the customer')
      assert.notEqual(otherCustomer.body.id, first.body.id)

      const newKey = await place(buyer, key + '-next')
      assert.equal(newKey.status, 201)
      assert.notEqual(newKey.body.id, first.body.id)
    })

    await t.test('money is stored as integer paise and returned in rupees', async () => {
      const res = await place(buyer, randomUUID(), {
        restaurant_id: shop.id,
        items: [{ name: 'Lassi', quantity: 3, price: 41.5 }],
      })
      assert.equal(res.status, 201)
      assert.equal(res.body.total, 124.5)
      const { rows: [row] } = await app.pool.query('SELECT total_paise FROM orders WHERE id = $1', [res.body.id])
      assert.equal(row.total_paise, '12450', 'pg returns bigint as a string')
    })

    await t.test('without delivery_location the customer\'s registered point is used', async () => {
      const res = await place(buyer, randomUUID(), { restaurant_id: shop.id, total: 99 })
      assert.equal(res.status, 201)
      assert.deepEqual(res.body.delivery_location, near)
      assert.deepEqual(res.body.pickup, near)
      assert.ok(Date.parse(res.body.promised_at) > Date.parse(res.body.created_at))
    })

    await t.test('invalid input is rejected with the 422 envelope and field details', async () => {
      const cases = {
        'total disagrees with items': { ...basket, total: 249 },
        'three decimal places': { restaurant_id: shop.id, total: 12.555 },
        'float noise': { restaurant_id: shop.id, total: 0.1 + 0.2 },
        'latitude out of range': { ...basket, delivery_location: { lat: 91, lng: 76 } },
        'incomplete point': { ...basket, delivery_location: { lat: 30.7 } },
        'missing restaurant': { total: 250 },
        'restaurant is not a uuid': { restaurant_id: 'S1', total: 250 },
        'quantity zero': { restaurant_id: shop.id, items: [{ name: 'Roll', quantity: 0, price: 10 }] },
        'fractional quantity': { restaurant_id: shop.id, items: [{ name: 'Roll', quantity: 1.5, price: 10 }] },
        'negative total': { restaurant_id: shop.id, total: -5 },
        'total as a string': { restaurant_id: shop.id, total: '250' },
        'no total and unpriced items': { restaurant_id: shop.id, items: [{ name: 'Roll', quantity: 1 }] },
        'partly priced items': { restaurant_id: shop.id, total: 20, items: [{ name: 'A', price: 10 }, { name: 'B' }] },
        'item without name or id': { restaurant_id: shop.id, items: [{ quantity: 1, price: 10 }] },
        'body is an array': [basket],
      }
      for (const [label, body] of Object.entries(cases)) {
        const res = await place(buyer, randomUUID(), body)
        assert.equal(res.status, 422, label)
        assert.equal(res.body.error.code, 'validation_error', label)
        assert.ok(res.body.error.message, label)
        assert.ok(Array.isArray(res.body.error.details) && res.body.error.details.length, label)
      }
      const notShop = await place(buyer, randomUUID(), { ...basket, restaurant_id: rider.id })
      assert.equal(notShop.status, 422)
      assert.equal(notShop.body.error.code, 'unknown_restaurant')

      const noKey = await call('POST', '/api/orders', { token: buyer.token, body: basket })
      assert.equal(noKey.status, 400)
      assert.equal(noKey.body.error.code, 'idempotency_key_required')
      assert.equal((await place(buyer, 'k'.repeat(201))).status, 422)

      const badJson = await call('POST', '/api/orders', {
        token: buyer.token, body: '{"restaurant_id":', headers: { 'Idempotency-Key': randomUUID() },
      })
      assert.equal(badJson.status, 400)
      assert.equal(badJson.body.error.code, 'bad_json')

      const noContentType = await fetch(app.base + '/api/orders', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + buyer.token, 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(basket), // fetch labels a string body text/plain
      })
      assert.equal(noContentType.status, 201, 'JSON is accepted even without a JSON Content-Type')

      const { rows } = await app.pool.query('SELECT count(*)::int AS n FROM orders WHERE total_paise = 24900')
      assert.equal(rows[0].n, 0, 'nothing invalid was stored')
    })

    await t.test('identity, role and ownership are checked separately', async () => {
      const order = (await place(buyer, randomUUID())).body
      const url = '/api/orders/' + order.id
      const key = app.config.jwtSecret
      const now = Math.floor(Date.now() / 1000)
      const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
      const tokens = {
        'missing token': undefined,
        'not a JWT': 'not.a.jwt',
        'signed with another key': issue(buyer.id, 'customer', 'x'.repeat(64)),
        'alg none': `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: buyer.id, role: 'admin', iss: 'tomato-live', iat: now, exp: now + 60 })}.`,
        'wrong issuer': jwt.sign({ role: 'customer' }, key, { subject: buyer.id, issuer: 'evil', expiresIn: '1h' }),
        'expired': jwt.sign({ role: 'customer', exp: now - 60 }, key, { subject: buyer.id, issuer: 'tomato-live' }),
        'unknown role': issue(buyer.id, 'superuser', key),
        'HS512 instead of HS256': jwt.sign({ role: 'customer' }, key, { subject: buyer.id, issuer: 'tomato-live', algorithm: 'HS512', expiresIn: '1h' }),
      }
      for (const [label, token] of Object.entries(tokens)) {
        const res = await call('GET', url, { token })
        assert.equal(res.status, 401, label)
        assert.ok(res.body.error.code && res.body.error.message, label)
      }
      assert.equal((await call('GET', url, { token: other.token })).status, 403, 'another customer')
      assert.equal((await call('GET', url, { token: rider.token })).status, 403, 'a rider not assigned to it')
      assert.equal((await call('GET', url, { token: shop.token })).status, 200, 'the owning restaurant')
      assert.equal((await call('GET', url, { token: issue(randomUUID(), 'admin', key) })).status, 200, 'an admin')
      const own = await call('GET', url, { token: buyer.token })
      assert.equal(own.status, 200)
      assert.deepEqual(own.body, order)

      assert.equal((await call('GET', '/api/orders/' + randomUUID(), { token: buyer.token })).status, 404)
      assert.equal((await call('GET', '/api/orders/not-a-uuid', { token: buyer.token })).status, 404)
      assert.equal((await place(rider, randomUUID())).status, 403, 'riders cannot order')
      assert.equal((await place(shop, randomUUID())).status, 403, 'restaurants cannot order')
    })

    await t.test('unknown routes answer with the JSON envelope', async () => {
      const res = await call('GET', '/api/nope', { token: buyer.token })
      assert.equal(res.status, 404)
      assert.equal(res.body.error.code, 'not_found')
    })
  } finally {
    await app.close()
  }
})

test('the fixture route does not exist unless ENABLE_EVAL is exactly "true"', async () => {
  for (const flag of ['false', 'TRUE', undefined]) {
    const app = await startApp({ ENABLE_EVAL: flag })
    try {
      const res = await http(app.base)('POST', '/api/eval/actors', { body: { customers: 1 } })
      assert.equal(res.status, 404, `ENABLE_EVAL=${flag}`)
    } finally {
      await app.close()
    }
  }
})
