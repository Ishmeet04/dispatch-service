// Pure-function tests: no database, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { money, placeOrder } from '../src/schemas.js'
import { fingerprint } from '../src/orders.js'
import { loadConfig } from '../src/config.js'
import { issue, verify } from '../src/auth.js'
import { km, promiseSeconds } from '../src/eta.js'

test('money converts rupees to integer paise and refuses float noise', () => {
  assert.equal(money.parse(125.5), 12550)
  assert.equal(money.parse(250), 25000)
  assert.equal(money.parse(0.01), 1)
  assert.equal(money.parse(9_999_999_999.99), 999_999_999_999)
  for (const bad of [0, -1, 1.005, 0.1 + 0.2, 1e-7, 1e13, Number.NaN, '250']) {
    assert.equal(money.safeParse(bad).success, false, String(bad))
  }
})

test('an order needs a total or a fully priced basket, and they must agree', () => {
  const restaurant_id = randomUUID()
  assert.equal(placeOrder.parse({ restaurant_id, total: 250 }).totalPaise, 25000)
  const basket = placeOrder.parse({ restaurant_id, items: [{ name: 'Roll', quantity: 2, price: 125 }] })
  assert.equal(basket.totalPaise, 25000)
  assert.equal(placeOrder.parse({ restaurant_id, items: [{ name: 'Roll', price: 10 }] }).items[0].quantity, 1)
  assert.equal(placeOrder.parse({ restaurant_id, total: 5, items: [{ name: 'Roll' }] }).totalPaise, 500)
  assert.equal(placeOrder.safeParse({ restaurant_id, total: 249, items: [{ name: 'Roll', quantity: 2, price: 125 }] }).success, false)
  assert.equal(placeOrder.safeParse({ restaurant_id }).success, false)
})

test('the fingerprint ignores key order and number spelling but not meaning', () => {
  const restaurant_id = randomUUID()
  const print = body => fingerprint(placeOrder.parse(body))
  const a = print({ restaurant_id, total: 250, items: [{ name: 'Roll', quantity: 2, price: 125 }] })
  const b = print({ items: [{ price: 125.0, quantity: 2, name: 'Roll' }], total: 250.00, restaurant_id })
  assert.equal(a, b)
  assert.equal(print({ restaurant_id, total: 250 }), print({ restaurant_id, total: 250, delivery_location: null }))
  assert.notEqual(a, print({ restaurant_id, total: 250, items: [{ name: 'Roll', quantity: 2, price: 125 }], delivery_location: { lat: 1, lng: 2 } }))
  const twoItems = [{ name: 'A', price: 1 }, { name: 'B', price: 2 }]
  assert.notEqual(print({ restaurant_id, items: twoItems }), print({ restaurant_id, items: [...twoItems].reverse() }))
})

test('configuration fails fast and only the exact string "true" enables the fixture', () => {
  const env = {
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: 'j'.repeat(64),
    WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  }
  assert.equal(loadConfig({ ...env, ENABLE_EVAL: 'true' }).evalEnabled, true)
  assert.equal(loadConfig({ ...env, ENABLE_EVAL: 'false' }).evalEnabled, false)
  assert.equal(loadConfig(env).port, 8000)
  assert.throws(() => loadConfig({ ...env, JWT_SECRET: 'short' }), /JWT_SECRET/)
  assert.throws(() => loadConfig({ ...env, WEBHOOK_SECRET: env.JWT_SECRET }), /must be different/)
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: undefined }), /DATABASE_URL/)
})

test('tokens carry subject, role, issuer and expiry', () => {
  const key = 'k'.repeat(64)
  const id = randomUUID()
  const claims = verify(issue(id, 'rider', key), key)
  assert.equal(claims.sub, id)
  assert.equal(claims.role, 'rider')
  assert.equal(claims.iss, 'tomato-live')
  assert.equal(claims.exp - claims.iat, 24 * 3600)
  assert.throws(() => verify(issue(id, 'rider', key), 'z'.repeat(64)))
})

test('the promise adds 20 minutes to straight-line travel at 20 km/h', () => {
  const pickup = { lat: 30.640, lng: 76.730 }
  const drop = { lat: 30.650, lng: 76.730 }
  assert.ok(Math.abs(km(pickup, drop) - 1.112) < 0.001)
  assert.equal(promiseSeconds(pickup, drop), Math.ceil(1200 + 180 * km(pickup, drop)))
  assert.equal(promiseSeconds(pickup, pickup), 1200)
})
