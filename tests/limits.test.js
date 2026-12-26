// Bonus: token-bucket rate limits (workbook p. 25).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { startApp, http, world } from './helpers.js'
import { rateLimit, take } from '../src/limits.js'

test('token bucket: spend, refuse with a wait, refill over time', async () => {
  const app = await startApp()
  try {
    const key = app.config.ns + ':rl:unit'
    const rule = { burst: 3, perMinute: 120 } // 2 tokens per second
    const results = []
    for (let i = 0; i < 4; i++) results.push(await take(app.redis, key, rule))
    assert.deepEqual(results.map(r => r[0]), [1, 1, 1, 0], 'three in the bucket, the fourth is refused')
    assert.equal(results[3][2], 1, 'seconds until the next token')
    await sleep(600)
    assert.equal((await take(app.redis, key, rule))[0], 1, '0.6 s at 2 tokens per second refills one token')
    assert.ok(await app.redis.pttl(key) > 100_000, 'an idle bucket expires after two minutes')
  } finally {
    await app.close()
  }
})

test("exhausting rider A's ping allowance leaves rider B and other routes unaffected", async () => {
  const app = await startApp()
  const call = http(app.base)
  try {
    const w = await world(app, { riders: 2 })
    const [a, b] = w.riders
    const pingAs = rider => call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: w.near })
    // Ping until the first refusal. The bucket refills 2 tokens a second while we ping, so
    // allow for what came back during the run.
    const started = Date.now()
    let passed = 0
    let denied
    while (!denied && passed < 300) {
      const answers = await Promise.all(Array.from({ length: 10 }, () => pingAs(a)))
      passed += answers.filter(res => res.status === 200).length
      denied = answers.find(res => res.status !== 200)
    }
    const refilled = Math.ceil(((Date.now() - started) / 1000) * 2)
    assert.ok(passed >= 120 && passed <= 120 + refilled, `${passed} pings passed, ${refilled} tokens refilled`)
    assert.equal(denied.status, 429)
    assert.equal(denied.body.error.code, 'rate_limited')
    assert.ok(Number(denied.headers.get('retry-after')) >= 1, 'Retry-After says when to come back')
    assert.equal((await pingAs(b)).status, 200, 'B has its own bucket')
    assert.equal((await call('GET', `/api/riders/${a.id}/offers`, { token: a.token })).status, 200,
      'the offers inbox is not limited')
  } finally {
    await app.close()
  }
})

test('the public fixture is limited per source address; RATE_LIMITS=off removes every limit', async () => {
  const limited = await startApp()
  try {
    const call = http(limited.base)
    const answers = await Promise.all(Array.from({ length: 61 }, () => call('POST', '/api/eval/actors', { body: {} })))
    const codes = answers.map(res => res.status).sort()
    assert.equal(codes.filter(c => c === 200).length, 60)
    assert.equal(codes.filter(c => c === 429).length, 1)
  } finally {
    await limited.close()
  }
  const open = await startApp({ RATE_LIMITS: 'off' })
  try {
    const call = http(open.base)
    const answers = await Promise.all(Array.from({ length: 70 }, () => call('POST', '/api/eval/actors', { body: {} })))
    assert.ok(answers.every(res => res.status === 200))
  } finally {
    await open.close()
  }
})

test('if Redis cannot be reached, the limiter lets the request through', async () => {
  const broken = {
    defineCommand() {},
    takeToken: async () => { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }) },
  }
  const limit = rateLimit({ redis: broken, config: { rateLimits: true, ns: 'x' } }, 'ping')
  let passed = 'not called'
  await limit({ actor: { id: 'rider' } }, { set() {} }, err => { passed = err })
  assert.equal(passed, undefined, 'next() without an error: fail open')
})
