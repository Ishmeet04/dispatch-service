// Tomato Live practice checks. Run on Node 24 with a dedicated local test DB.
// Usage: node scripts/check.mjs 1        or: node scripts/check.mjs 8 8000
// The script makes real requests to the local server and creates synthetic data.
// The checks follow the guide's response conventions, not a hidden grading API.
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'

const stage = Number(process.argv[2])
const deadlines = process.argv[3] === '--deadlines'
const port = Number((deadlines ? undefined : process.argv[3]) ?? process.env.PORT ?? 8000)
if (!Number.isInteger(stage) || stage < 1 || stage > 8 ||
    !Number.isInteger(port) || port < 1 || port > 65535) {
  console.log('Usage: node scripts/check.mjs <1-8> [port, default 8000]')
  process.exit(2)
}
// BASE_URL points the checks at a deployment, e.g. BASE_URL=https://app.up.railway.app
const base = (process.env.BASE_URL ?? 'http://127.0.0.1:' + port).replace(/\/+$/, '')
const secret = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test'
const pages = [0,4,9,11,13,20,21,23,24]
const labels = ['', 'Server and OpenAPI', 'Evaluation actors', 'Order ownership and retries',
  'Payment and order transitions', 'Nearest offer and full delivery',
  'Concurrent accepts and capacity', 'Live tracking and ETA', 'Grounded support']
function pass(i) {
  console.log(`PASS ${i}   ${labels[i]}   (p. ${pages[i]})`)
}

function bearer(actor) {
  return actor ? { Authorization: 'Bearer ' + actor.token } : {}
}
async function request(method, path, actor, { data, raw, headers = {}, expect = 200 } = {}) {
  const body = raw ?? (data === undefined ? undefined : JSON.stringify(data))
  const res = await fetch(base + path, {
    method, body, signal: AbortSignal.timeout(12_000), redirect: 'error',
    headers: { ...bearer(actor), ...(body === undefined ? {} : {'Content-Type':'application/json'}), ...headers }
  })
  const details = method + ' ' + path
  let result
  try { result = await res.json() }
  catch { throw new Error(`${details} returned HTTP ${res.status} without a JSON body`) }
  if (res.status !== expect) {
    throw new Error(`${details} expected ${expect}, got ${res.status} (${result?.error?.code ?? 'check input or middleware'})`)
  }
  if (expect >= 400) {
    assert.ok(result?.error?.code && result?.error?.message, details + ' needs error.code and error.message')
  }
  return result
}
const get = (path, actor, expect) => request('GET', path, actor, {expect})
const post = (path, actor, data, expect, headers) => request('POST', path, actor, {data, expect, headers})

function signedPayment(orderId, amount = 250, age = 0) {
  const raw = JSON.stringify({id:randomUUID(), type:'payment.succeeded',data:{order_id:orderId,amount}})
  const ts = Math.floor(Date.now()/1000) - age
  const hex = createHmac('sha256', secret).update(ts + '.' + raw).digest('hex')
  return {raw, headers:{'X-Signature':`t=${ts},v1=${hex}`}}
}
const pay = (event, expect) => request('POST','/api/payments/webhook',null,{...event,expect})

// SSE frames may span TCP chunks. Dispatch only after a blank line.
async function* frames(response) {
  let rest = ''
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    rest += chunk
    let boundary
    while ((boundary = /\r?\n\r?\n/.exec(rest))) {
      const lines = rest.slice(0,boundary.index).split(/\r?\n/)
      rest = rest.slice(boundary.index + boundary[0].length)
      const kind = lines.find(l => l.startsWith('event:'))?.slice(6).trim()
      const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
      if (data) yield {kind, data: JSON.parse(data)}
    }
  }
}

async function check() {
  assert.equal((await get('/health')).status,'ok','GET /health should return {"status":"ok"}')
  const docs = await fetch(base + '/docs', {signal:AbortSignal.timeout(6000),redirect:'manual'})
  if ([301,302,307,308].includes(docs.status)) {
    const url = new URL(docs.headers.get('location'),base)
    assert.equal(url.origin,base,'Docs must be served locally')
    const next = await fetch(url,{signal:AbortSignal.timeout(6000),redirect:'error'})
    assert.ok(next.ok,'No Swagger UI at /docs/')
    await next.body?.cancel()
  } else assert.ok(docs.ok,'No Swagger UI at /docs')
  await docs.body?.cancel()
  const spec = await get('/openapi.json')
  assert.ok(spec.paths && spec.openapi,'GET /openapi.json needs an OpenAPI version and paths')
  pass(1)
  if (stage === 1) return

  // Isolate successive runs geographically. A fresh database remains the safest baseline.
  const lat = 22 + Math.random()*10
  const lng = 72 + Math.random()*9
  const point = offset => ({ lat: +(lat + offset).toFixed(6), lng:+lng.toFixed(6) })
  const fixture = await post('/api/eval/actors', null, {
    riders:2, customers:2, restaurants:1, rider_capacity:2, near:point(0)
  })
  assert.equal(fixture.riders?.length,2,'Expected two riders')
  assert.equal(fixture.customers?.length,2,'Expected two customers')
  assert.equal(fixture.restaurants?.length,1,'Expected one restaurant')
  const {riders:[a,b], customers:[buyer,outsider], restaurants:[shop]} = fixture
  const people = [a,b,buyer,outsider,shop]
  assert.ok(people.every(x => x.id && x.token),'Missing id or token')
  assert.equal(new Set(people.map(x => x.id)).size,5,'IDs must be unique')
  assert.ok(a.capacity===2 && b.capacity===2,'Expected two slots')
  pass(2)
  if (stage === 2) return

  const place = (key, expect=201, actor=buyer, total=250) =>
    post('/api/orders',actor,{restaurant_id:shop.id,total,delivery_location:point(.012)},
         expect,{'Idempotency-Key':key})
  const key = randomUUID()
  const order = await place(key)
  assert.ok(order.id && order.total === 250 && order.status === 'PLACED','Check order fields')
  const id = order.id
  const url = '/api/orders/' + id
  assert.equal((await place(key,200)).id,id,'Retry created a second order')
  await place(key,409,buyer,251)
  await place(randomUUID(),403,a)
  await get(url,null,401)
  await get(url,outsider,403)
  assert.equal((await get(url,buyer)).id,id)
  pass(3)
  if (stage === 3) return

  async function state(oid,actor,status,expect=200) {
    const result = await post(`/api/orders/${oid}/status`,actor,{status},expect)
    if (expect===200) assert.equal(result.status,status)
  }
  await state(id,shop,'ACCEPTED',409)
  await state(id,shop,'READY',409)
  const event = signedPayment(id)
  await pay({...event,raw:event.raw+' '},401)
  await pay(signedPayment(id,250,360),401)
  await pay(signedPayment(id,249),409)
  await pay(event,200)
  await pay(event,409)
  await state(id,shop,'ACCEPTED')
  if (stage === 4) {
    await state(id,shop,'READY')
    await state(id,shop,'CANCELLED')
    pass(4)
    return
  }

  const prefix = r => '/api/riders/' + r.id
  const ping = (r,off) => post(prefix(r)+'/location',r,point(off))
  const offers = async r => (await get(prefix(r)+'/offers',r)).offers
  const acceptPath = (r,offer) => prefix(r)+'/offers/'+offer.offer_id+'/accept'
  async function waitOffer(r,ids) {
    const deadline = performance.now()+6000
    do {
      const found = (await offers(r)).find(o => ids.includes(o.order_id))
      if (found) return found
      await sleep(100)
    } while (performance.now() < deadline)
    throw new Error('Offer missing. Inspect the dispatch_tasks row, BullMQ worker, GPS freshness and free slots.')
  }
  await ping(b,.005)
  await ping(a,.001)
  await post(prefix(a)+'/location',a,{lat:91,lng:0},422)
  await state(id,shop,'READY')
  pass(4)
  const offer = await waitOffer(a,[id])
  assert.ok(!(await offers(b)).some(o => o.order_id === id),'Both riders have the same offer')
  if (deadlines) {
    console.log('Waiting for the offer to expire. Only B will keep pinging.')
    const seenAt = performance.now()
    async function waitWithB(seconds) {
      const end=seenAt+seconds*1000
      while(performance.now()<end) {
        await ping(b,.005)
        await sleep(Math.max(0,Math.min(4800,end-performance.now())))
      }
    }
    await waitWithB(31)
    await post(acceptPath(a,offer),a,undefined,409)
    const rotated = await waitOffer(b,[id])
    assert.notEqual(rotated.offer_id,offer.offer_id)
    assert(!(await offers(a)).some(o=>o.order_id===id),'A retained the offer')
    await state(id,shop,'CANCELLED')
    console.log('PASS late accept rejected and B received a different offer')
    await waitWithB(62)
    const second = await place(randomUUID())
    await pay(signedPayment(second.id),200)
    await state(second.id,shop,'ACCEPTED')
    await state(second.id,shop,'READY')
    await waitOffer(b,[second.id])
    assert(!(await offers(a)).some(o=>o.order_id===second.id),'Silent rider got a new offer')
    await state(second.id,shop,'CANCELLED')
    console.log('PASS closer but silent rider skipped on a new order after 62 seconds')
    return
  }
  const taken = await post(acceptPath(a,offer),a)
  assert.equal(taken.rider_id,a.id,'Wrong assigned rider')
  assert.equal(taken.status,'READY','Rider acceptance is separate from pickup')
  await post(acceptPath(a,offer),a,undefined,409)

  if (stage >= 6) {
    const extra = []
    for (let i=0;i<2;i++) {
      const next = await place(randomUUID())
      extra.push(next.id)
      await pay(signedPayment(next.id),200)
      await state(next.id,shop,'ACCEPTED')
    }
    await Promise.all(extra.map(oid => state(oid,shop,'READY')))
    const [near,far] = await Promise.all([waitOffer(a,extra),waitOffer(b,extra)])
    assert.notEqual(near.order_id,far.order_id,'A and B must split the remaining orders')
    assert.equal((await offers(a)).length,1,'A has just one slot free')
    assert.equal((await offers(b)).length,1,'B should have one offer')
    const codes = await Promise.all(Array.from({length:8},async () => {
      const res = await fetch(base + acceptPath(a,near), {
        method:'POST', headers:bearer(a), signal:AbortSignal.timeout(12000), redirect:'error'
      })
      await res.text()
      return res.status
    }))
    assert.deepEqual(codes.sort(),[200,409,409,409,409,409,409,409],'Eight taps need a single winner')
    for (const oid of extra) await state(oid,shop,'CANCELLED')
    assert.equal((await offers(a)).length+(await offers(b)).length,0,'Cancellation leaked an offer')
  }

  if (stage < 7) {
    await state(id,a,'PICKED_UP')
    await state(id,a,'DELIVERED')
  } else {
    const track = who => fetch(base+url+'/track',{
      headers:bearer(who),signal:AbortSignal.timeout(16000),redirect:'error'
    })
    const denied = await track(outsider)
    await denied.body?.cancel()
    assert.equal(denied.status,403,'Check ownership before starting SSE')
    const res = await track(buyer)
    assert.ok(res.headers.get('content-type')?.includes('text/event-stream'),'SSE content type missing')
    const stream = frames(res)
    async function read(kind,status) {
      for (;;) {
        const item = await stream.next()
        assert.ok(!item.done,'Stream ended before '+kind+' '+status)
        if (item.value.kind===kind && item.value.data.status===status) return item.value.data
      }
    }
    try {
      await read('snapshot','READY')
      await state(id,a,'PICKED_UP')
      const before = await read('status','PICKED_UP')
      await ping(a,.009)
      const after = await read('location','PICKED_UP')
      assert.ok(after.eta_seconds>0 && after.eta_seconds<before.eta_seconds,'ETA should fall on approach')
      if (stage === 8) {
        const ask = (question,actor=buyer,expect=200) =>
          post('/api/support/ask',actor,{order_id:id,question},expect)
        const where = await ask('Where is my order?')
        const why = await ask('Why is it late?')
        assert.equal(where.status,'PICKED_UP')
        assert.equal(why.status,'PICKED_UP')
        assert.ok(where.tool_calls?.includes('get_order'),'Expose the observed tool call')
        assert.ok(why.tool_calls?.includes('classify_delay'),'Classify delay evidence')
        assert.equal(why.delay?.category,'IN_TRANSIT')
        await ask('Where is my order?',outsider,403)
      }
      await state(id,a,'DELIVERED')
      const final = await read('status','DELIVERED')
      assert.equal(final.eta_seconds,0)
      assert.equal(final.rider_location,null,'GPS must disappear at delivery')
    } finally { await stream.return() }
  }
  await state(id,shop,'CANCELLED',409)
  for (let i=5;i<=stage;i++) pass(i)
}
try {
  await check()
  console.log('Done. Predict the next failure before adding code.')
} catch (err) {
  console.error('CHECK FAILED:',err.message)
  if (err.cause?.code === 'ECONNREFUSED') console.error(`Start your server at ${base} first (page 4).`)
  else if (err.name === 'TimeoutError') console.error('Check the worker and SSE frames on pages 17, 23 and 31.')
  else console.error('Compare the request and response with pages 28–29.')
  process.exitCode = 1
}
