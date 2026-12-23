// A database lab. Replaces no app tables and does not exercise your HTTP handlers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { tx } from '../examples/tx.js'

const url = process.env.DATABASE_URL
if (!url || !['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname))
  throw Error('Provide a local DATABASE_URL')
const schema = 'lab_' + randomUUID().replaceAll('-','')
const db = new pg.Pool({connectionString:url, max:10, options:'-c search_path=' + schema})
const sql = name => readFile(new URL('../examples/'+name+'.sql',import.meta.url),'utf8')
const [ddl,reserve,accept,claim] = await Promise.all(['schema','reserve','accept','claim'].map(sql))
const rider=randomUUID(), riderB=randomUUID(), customer=randomUUID(), shop=randomUUID()
const future = new Date(Date.now()+60_000)
const lock = async (c,order,id) => {
  await c.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE',[order])
  await c.query('SELECT order_id FROM dispatch_tasks WHERE order_id=$1 FOR UPDATE',[order])
  await c.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE',[id])
}
async function reserveFor(order,id) {
  return tx(db,async c=>{
    await lock(c,order,id)
    return (await c.query(reserve,[order,id,future])).rows[0]
  })
}
async function take(f) {
  return tx(db,async c=>{
    await lock(c,f.order_id,f.rider_id)
    await c.query('SELECT id FROM offers WHERE id=$1 FOR UPDATE',[f.id])
    return (await c.query(accept,[f.order_id,f.rider_id,f.id,future])).rowCount
  })
}

test('PostgreSQL dispatch lab', async t=>{
  await db.query('CREATE SCHEMA '+schema)
  try {
    await db.query(ddl)
    for (const [id,role] of [[customer,'customer'],[shop,'restaurant'],[rider,'rider'],[riderB,'rider']])
      await db.query('INSERT INTO actors VALUES($1,$2,30.64,76.73)',[id,role])
    for(const id of [rider,riderB]) await db.query('INSERT INTO riders VALUES($1,2)',[id])
    const orders=(await db.query(`INSERT INTO orders(customer_id,restaurant_id,idem_key,
      fingerprint,total_paise,pickup_lat,pickup_lng,drop_lat,drop_lng,status,paid_at,promised_at)
      SELECT $1,$2,n::text,'demo',25000,30.64,76.73,30.65,76.73,'READY',
      clock_timestamp(),clock_timestamp()+interval '20 min'
      FROM generate_series(1,12) n RETURNING id`,[customer,shop])).rows.map(r=>r.id)
    await t.test('ten orders compete for two slots',async ()=>{
      const results = await Promise.all(orders.slice(0,10).map(id=>reserveFor(id,rider)))
      assert.deepEqual(results.filter(Boolean).map(x=>x.slot).sort(),[1,2])
    })
    await t.test('two riders compete for one order and eight taps race',async ()=>{
      await db.query("UPDATE offers SET state='CANCELLED'")
      const winners=(await Promise.all([rider,riderB].map(r=>reserveFor(orders[10],r)))).filter(Boolean)
      assert.equal(winners.length,1)
      const taps=await Promise.all(Array.from({length:8},()=>take(winners[0])))
      assert.equal(taps.reduce((a,b)=>a+b,0),1)
    })
    await t.test('late accept fails while an expired offer still says OPEN',async ()=>{
      const f=await reserveFor(orders[11],rider)
      await db.query(`UPDATE offers SET created_at=clock_timestamp()-interval '31 seconds',
        expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,[f.id])
      assert.equal(await take(f),0)
    })
    await t.test('a rollback leaves no task, a crashed relay can be replaced',async ()=>{
      const q="INSERT INTO dispatch_tasks(order_id,kind,due_at) VALUES($1,'match',clock_timestamp())"
      await assert.rejects(tx(db,async c=>{
        await c.query(q,[orders[0]])
        throw Error('injected failure')
      }),/injected failure/)
      assert.equal((await db.query(claim)).rowCount,0)
      await db.query(q,[orders[0]])
      const tasks=(await Promise.all([db.query(claim),db.query(claim)])).flatMap(r=>r.rows)
      assert.equal(tasks.length,1)
      await db.query("UPDATE dispatch_tasks SET lease_until=clock_timestamp()-interval '1 ms'")
      assert.equal((await db.query(claim)).rows[0].rev,tasks[0].rev)
    })
    await t.test('offer and delayed task share one exact deadline, old revisions are harmless',async ()=>{
      const [arm,rematch]=await Promise.all([sql('arm'),sql('rematch')])
      const oid=orders[0]
      const old=(await db.query('SELECT rev FROM dispatch_tasks WHERE order_id=$1',[oid])).rows[0].rev
      const offered=await tx(db,async c=>{
        await lock(c,oid,riderB)
        const f=(await c.query(reserve,[oid,riderB,future])).rows[0]
        const result=await c.query(arm,[oid,old,f.id])
        assert.equal(result.rowCount,1)
        return {f,rev:result.rows[0].rev}
      })
      assert.equal((await db.query(arm,[oid,old,offered.f.id])).rowCount,0)
      const delayed=(await db.query(claim)).rows[0]
      assert.equal(delayed.rev,offered.rev)
      assert(delayed.delay_ms>0 && delayed.delay_ms<=30000)
      const sameTime=await db.query('SELECT due_at=expires_at AS ok FROM dispatch_tasks t JOIN offers f ON t.offer_id=f.id')
      assert.equal(sameTime.rows[0].ok,true)
      // Move test timestamps back instead of sleeping for the production deadline.
      await tx(db,async c=>{
        await lock(c,oid,riderB)
        await c.query(`UPDATE offers SET state='EXPIRED',created_at=clock_timestamp()-interval '31 seconds',
          expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,[offered.f.id])
        assert.equal((await c.query(rematch,[oid,offered.rev,offered.f.id])).rowCount,1)
      })
      assert.equal((await db.query(rematch,[oid,offered.rev,offered.f.id])).rowCount,0)
      assert.equal(await reserveFor(oid,riderB),undefined,'Same rider must cool down')
    })
    await t.test('direct writes cannot invent slot 3 or fake a larger capacity',async ()=>{
      const q=`INSERT INTO offers(order_id,rider_id,rider_capacity,slot,created_at,expires_at)
        VALUES($1,$2,$3,3,clock_timestamp(),clock_timestamp()+interval '30 seconds')`
      await assert.rejects(db.query(q,[orders[0],rider,2]),{code:'23514'})
      await assert.rejects(db.query(q,[orders[0],rider,3]),{code:'23503'})
    })
  } finally {
    await db.query('DROP SCHEMA '+schema+' CASCADE')
  }
}).finally(()=>db.end())
