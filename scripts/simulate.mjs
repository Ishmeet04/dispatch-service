// Synthetic, local-only load generator. Use a fresh practice database and Redis.
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const [orders=200, riders=100, spread=10] = process.argv.slice(2).map(Number)
const port=Number(process.env.PORT ?? 8000)
for(const [n,lo,hi] of [[orders,1,500],[riders,1,500],[spread,0,105],[port,1,65535]])
  assert(Number.isInteger(n) && n>=lo && n<=hi,'Usage: npm run simulate -- [orders 1..500] [riders 1..500] [arrival seconds 0..105]')
// BASE_URL points the simulator at a deployment, e.g. BASE_URL=https://app.up.railway.app
const base=(process.env.BASE_URL ?? 'http://127.0.0.1:'+port).replace(/\/+$/,'')
const secret=process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test'
const now=()=>performance.now()
let done=false, pending=0
const waiters=[]
async function http(path,actor,body,headers={},method='POST') {
  if(pending>=36) await new Promise(resolve=>waiters.push(resolve))
  else pending++
  try {
    const r=await fetch(base+path,{
      method, redirect:'error',signal:AbortSignal.timeout(12000),
      headers:{'Content-Type':'application/json',...(actor?{Authorization:'Bearer '+actor.token}:{}),...headers},
      body:body===undefined?undefined:JSON.stringify(body)
    })
    const data=await r.json()
    if(!r.ok) throw Error(method+' '+path+' got '+r.status+' '+(data.error?.code??''))
    return data
  } finally {
    if(waiters.length) waiters.shift()()
    else pending--
  }
}
async function payment(id) {
  const event={id:randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:250}}
  const ts=Math.floor(Date.now()/1000)
  const digest=createHmac('sha256',secret).update(ts+'.'+JSON.stringify(event)).digest('hex')
  await http('/api/payments/webhook',null,event,{'X-Signature':'t='+ts+',v1='+digest})
}
const state=(id,user,status)=>http('/api/orders/'+id+'/status',user,{status})
const route=r=>'/api/riders/'+r.id
const at=(i,t)=>({lat:30.64+0.005*Math.sin(i*2.4+t/8),lng:76.73+0.005*Math.cos(i*2.4+t/8)})
const ready=new Map(), claiming=new Set(), assigned=new Map(), delivered=new Set()
const times=[], loads=new Map()
let peak=0, gps=0, error
const spawned=[]
function supervise(task) {
  spawned.push(task.catch(err=>{error??=err;done=true}))
}
async function deliver(r,offer) {
  const id=offer.order_id
  const order=await http(route(r)+'/offers/'+offer.offer_id+'/accept',r)
  assert.equal(order.rider_id,r.id)
  assert.equal(order.id,id)
  assert(!assigned.has(id),'Two accepted riders for one order')
  assigned.set(id,r.id)
  const n=(loads.get(r.id)??0)+1
  loads.set(r.id,n)
  peak=Math.max(peak,n)
  assert(n<=r.capacity,'Observed capacity breach, examine event history')
  times.push(now()-ready.get(id))
  await sleep(2000)
  if(done) return
  await state(id,r,'PICKED_UP')
  await sleep(4000)
  if(done) return
  await state(id,r,'DELIVERED')
  loads.set(r.id,loads.get(r.id)-1)
  delivered.add(id)
}
async function cycle(every,fn) {
  while(!done) {
    const next=now()+every
    await fn()
    while(!done && now()<next) await sleep(Math.min(next-now(),200))
  }
}
async function main() {
  const a=await http('/api/eval/actors',null,{riders,restaurants:5,customers:orders,
    near:{lat:30.64,lng:76.73},rider_capacity:2})
  const move=async t=>Promise.all(a.riders.map(async(r,i)=>{
    await http(route(r)+'/location',r,at(i,t))
    gps++
  }))
  await move(0)
  const start=now()
  supervise(cycle(5000,async()=>{
    const t=(now()-start)/1000
    if(t>1) await move(t)
  }))
  supervise(cycle(1000,()=>Promise.all(a.riders.map(async r=>{
    const {offers}=await http(route(r)+'/offers',r,undefined,{},'GET')
    for(const offer of offers) {
      if(done) return
      const id=offer.order_id
      if(!ready.has(id)) throw Error('Unexpected order. Use isolated test services.')
      if(claiming.has(offer.offer_id)) continue
      claiming.add(offer.offer_id)
      supervise(deliver(r,offer))
    }
  }))))
  let next=0
  async function buyer() {
    while(!done && next<orders) {
      const i=next++
      const due=start+spread*1000*i/Math.max(1,orders-1)
      while(!done && now()<due) await sleep(Math.min(200,due-now()))
      if(done) return
      const shop=a.restaurants[i%5]
      const order=await http('/api/orders',a.customers[i],{restaurant_id:shop.id,total:250,
        delivery_location:at(i,25)},{'Idempotency-Key':randomUUID()})
      await payment(order.id)
      await state(order.id,shop,'ACCEPTED')
      ready.set(order.id,now())
      await state(order.id,shop,'READY')
    }
  }
  for(let j=0;j<Math.min(orders,24);j++) supervise(buyer())
  while(!done && delivered.size<orders && now()-start<120000) await sleep(100)
  done=true
  const duration=now()-start
  await Promise.all(spawned)
  times.sort((a,b)=>a-b)
  console.log(JSON.stringify({orders,riders,spread,gps,readyRequests:ready.size,
    accepted:assigned.size,delivered:delivered.size,peakObservedPerRider:peak,
    p95ReadyRequestToAcceptMs:times.length?Math.round(times[Math.ceil(.95*times.length)-1]):null,
    elapsedSeconds:+(duration/1000).toFixed(2)},null,2))
  if(error) throw error
  assert.equal(delivered.size,orders,'Incomplete run after 120 seconds')
  assert(duration<=120000,'Run exceeded 120 seconds')
}
main().catch(e=>{done=true;console.error('Simulation failed:',e.message);process.exitCode=1})
