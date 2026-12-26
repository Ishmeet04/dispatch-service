// Dispatch: offer a READY order to the nearest free rider, decide a rider's tap, and move an
// ignored offer on to the next rider. The BullMQ worker calls match() and expire(); the HTTP
// routes call inbox() and accept().
//
// Each step is ONE short PostgreSQL transaction that locks rows in the global order
// (workbook p. 8): order -> dispatch task -> rider -> offer. Redis ("who is near, who is
// online") is read BEFORE the transaction. PostgreSQL has the final word on ownership:
//   one_live_order  unique index: never two live (OPEN or ACCEPTED) offers for one order
//   one_live_slot   unique index: never two orders in one rider slot; slots are 1..capacity
//   one_winner      unique index: an order is accepted at most once
// A queued job carries only { orderId, rev }. Every handler re-reads the task under its lock
// and returns quietly when the revision has moved on, so duplicate and late jobs are harmless.
import { tx } from './db.js'
import { conflict, notFound } from './errors.js'
import { candidates, keys, RADIUS_KM } from './geo.js'
import { orderRow } from './orders.js'
import { notifyOrder } from './notify.js'
import { log } from './log.js'

export const OFFER_SECONDS = 30 // the brief: accept within 30 seconds or the order moves on
export const COOLDOWN_SECONDS = 60 // a rider who let an offer expire is skipped for that order
export const RETRY_SECONDS = 1 // nobody free: search again this much later
// Surge (bonus, workbook p. 25): when this many orders are waiting for a rider at once, search
// twice as far. Nearest-first ordering is kept, so the extra radius only adds riders at the end.
export const SURGE_BACKLOG = 10
export const SURGE_RADIUS_KM = 10

// ---------------------------------------------------------------- SQL (workbook pp. 16-20)

// Plain read, no locks: which ranked riders LOOK free for this order right now? Only an
// optimisation, so a busy city does not cost one transaction per busy rider. The locked
// reservation below checks everything again.
const LOOKS_FREE = `
SELECT r.id
FROM riders r
WHERE r.id = ANY($2::uuid[])
  AND (SELECT count(*) FROM offers f
       WHERE f.rider_id = r.id AND f.state IN ('OPEN', 'ACCEPTED')) < r.capacity
  AND NOT EXISTS (
    SELECT 1 FROM offers f
    WHERE f.order_id = $1 AND f.rider_id = r.id AND f.state = 'EXPIRED'
      AND f.expires_at > clock_timestamp() - interval '${COOLDOWN_SECONDS} seconds')`

// Run after locking the order, its task and the rider, on the same client. Takes the lowest
// free slot, copies the capacity from the locked rider row (the composite foreign key rejects
// a made-up value) and starts the 30-second window at one database instant. Nothing is
// inserted if the order is no longer READY, if the rider went silent ($3 = liveUntil from
// candidates(), compared AFTER the lock waits) or if the rider is cooling down. ON CONFLICT
// turns a unique-index clash into "no row" instead of an error.
const RESERVE = `
WITH free AS (
  SELECT r.id, r.capacity, s.n
  FROM riders r CROSS JOIN LATERAL generate_series(1, r.capacity) AS s(n)
  WHERE r.id = $2 AND NOT EXISTS (
    SELECT 1 FROM offers f
    WHERE f.rider_id = r.id AND f.slot = s.n AND f.state IN ('OPEN', 'ACCEPTED'))
  ORDER BY s.n LIMIT 1
), instant AS MATERIALIZED (SELECT clock_timestamp() AS ts)
INSERT INTO offers (order_id, rider_id, rider_capacity, slot, created_at, expires_at, distance_km, surge)
SELECT o.id, free.id, free.capacity, free.n, ts, ts + interval '${OFFER_SECONDS} seconds', $4::float8, $5::boolean
FROM orders o CROSS JOIN free CROSS JOIN instant
WHERE o.id = $1 AND o.status = 'READY' AND ts < $3::timestamptz
  AND NOT EXISTS (
    SELECT 1 FROM offers f
    WHERE f.order_id = o.id AND f.rider_id = free.id AND f.state = 'EXPIRED'
      AND f.expires_at > ts - interval '${COOLDOWN_SECONDS} seconds')
ON CONFLICT DO NOTHING
RETURNING *`

// Same transaction as RESERVE: the match task becomes an expiry task due at the offer's exact
// deadline, with a fresh revision (old jobs become stale) and a lease the relay can take now.
const ARM = `
UPDATE dispatch_tasks t
SET rev = gen_random_uuid(), kind = 'expire', offer_id = f.id,
    due_at = f.expires_at, lease_until = '-infinity'
FROM offers f
WHERE t.order_id = $1 AND t.rev = $2 AND t.kind = 'match'
  AND f.order_id = t.order_id AND f.id = $3 AND f.state = 'OPEN'
RETURNING t.rev`

// Nobody was free: the same match task, a fresh revision, due a second later.
const RETRY = `
UPDATE dispatch_tasks
SET rev = gen_random_uuid(), due_at = clock_timestamp() + interval '${RETRY_SECONDS} seconds',
    lease_until = '-infinity'
WHERE order_id = $1 AND rev = $2 AND kind = 'match'
RETURNING rev`

// After the offer was marked EXPIRED: back to a match task, due immediately.
const REMATCH = `
UPDATE dispatch_tasks
SET rev = gen_random_uuid(), kind = 'match', offer_id = NULL,
    due_at = clock_timestamp(), lease_until = '-infinity'
WHERE order_id = $1 AND rev = $2 AND kind = 'expire' AND offer_id = $3
RETURNING rev`

// The tap. Run after locking order, task, rider and offer; the time is read ONCE, after all
// lock waits (clock_timestamp(), not now(): now() is frozen when the transaction began).
// $1 order, $2 rider, $3 offer, $4 the rider's presence deadline.
const ACCEPT = `
WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS ts)
UPDATE offers f SET state = 'ACCEPTED', accepted_at = instant.ts
FROM orders o, instant
WHERE o.id = $1 AND o.status = 'READY' AND f.order_id = o.id
  AND f.rider_id = $2 AND f.id = $3 AND f.state = 'OPEN'
  AND instant.ts < f.expires_at AND instant.ts < $4::timestamptz
RETURNING f.*`

// The dispatch backlog: match tasks already due at the database clock (partial index match_due).
const BACKLOG = "SELECT count(*)::int AS waiting FROM dispatch_tasks WHERE kind = 'match' AND due_at <= clock_timestamp()"

// The radius for this search: 5 km normally, 10 km while 10 or more orders are waiting.
export async function searchRadius(pool) {
  const { rows: [{ waiting }] } = await pool.query(BACKLOG)
  const surge = waiting >= SURGE_BACKLOG
  return { km: surge ? SURGE_RADIUS_KM : RADIUS_KM, surge, waiting }
}

// Reads the order and task rows under lock, in the global order.
async function lockOrderAndTask(c, orderId) {
  const { rows: [order] } = await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [orderId])
  const { rows: [task] } = await c.query(
    `SELECT rev, kind, offer_id, due_at <= clock_timestamp() AS due
     FROM dispatch_tasks WHERE order_id = $1 FOR UPDATE`, [orderId])
  return { order, task }
}

const event = (c, orderId, kind, riderId) => c.query(
  "INSERT INTO events (order_id, kind, status, rider_id) VALUES ($1, $2, 'READY', $3)",
  [orderId, kind, riderId])

// The relay re-queues a task whose lease is in the past, with the delay left until due_at.
const handBack = (c, orderId) => c.query(
  "UPDATE dispatch_tasks SET lease_until = '-infinity' WHERE order_id = $1", [orderId])

// ---------------------------------------------------------------- match

// A match job: offer the order to the nearest online rider with a free slot, or wait.
// Returns { outcome: 'offered' | 'waiting' | 'stale' | 'early', ... } (kept by BullMQ).
export async function match(deps, { orderId, rev }) {
  const { pool } = deps
  // 1. Cheap read without locks: is this job still current, and where is the pickup?
  const { rows: [task] } = await pool.query(
    `SELECT t.rev, t.kind, o.status, o.pickup_lat, o.pickup_lng
     FROM dispatch_tasks t JOIN orders o ON o.id = t.order_id
     WHERE t.order_id = $1`, [orderId])
  if (!task || task.rev !== rev || task.kind !== 'match' || task.status !== 'READY') {
    return { outcome: 'stale' }
  }
  // 2. Rank riders from the pickup point (Redis), outside any transaction. The radius widens
  //    from 5 to 10 km while the backlog is 10 or more (surge).
  const radius = await searchRadius(pool)
  const ranked = await candidates(deps, { lat: task.pickup_lat, lng: task.pickup_lng }, radius.km)
  const free = await looksFree(pool, orderId, ranked)
  // 3. One short transaction per rider, nearest first, until one reservation succeeds.
  for (const rider of free) {
    const result = await offerTo(deps, orderId, rev, rider, radius.surge)
    if (result.outcome !== 'busy') return result
  }
  // 4. Nobody free right now: keep the order waiting and search again shortly.
  return retryLater(pool, orderId, rev)
}

async function looksFree(pool, orderId, ranked) {
  if (!ranked.length) return []
  const { rows } = await pool.query(LOOKS_FREE, [orderId, ranked.map(r => r.id)])
  const free = new Set(rows.map(r => r.id))
  return ranked.filter(r => free.has(r.id)) // keeps nearest-first order
}

// Tries ONE rider in its own transaction. `rider` is a candidates() entry { id, km, liveUntil }.
// 'busy' means this rider cannot take it (no slot, silent, cooling down): try the next one.
// The offer records the rider's distance and whether the surge radius was in force.
export async function offerTo({ pool }, orderId, rev, rider, surge = false) {
  const result = await tx(pool, async c => {
    const { order, task } = await lockOrderAndTask(c, orderId)
    if (order?.status !== 'READY' || task?.rev !== rev || task.kind !== 'match') return { outcome: 'stale' }
    if (!task.due) {
      await handBack(c, orderId) // the job ran early: re-queue with the remaining delay
      return { outcome: 'early' }
    }
    const { rows: live } = await c.query(
      "SELECT 1 FROM offers WHERE order_id = $1 AND state IN ('OPEN', 'ACCEPTED')", [orderId])
    if (live.length) {
      log.warn('match task beside a live offer', { orderId }) // impossible by construction
      return { outcome: 'stale' }
    }
    await c.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [rider.id])
    // A NEW statement after the rider lock, so it sees every slot committed while we waited.
    const { rows: [offer] } = await c.query(RESERVE, [orderId, rider.id, rider.liveUntil, rider.km ?? null, surge])
    if (!offer) return { outcome: 'busy' }
    const armed = await c.query(ARM, [orderId, rev, offer.id])
    if (armed.rowCount !== 1) throw new Error('dispatch task changed while locked') // rolls back
    await event(c, orderId, 'offered', rider.id)
    return { outcome: 'offered', offerId: offer.id, riderId: rider.id, slot: offer.slot, km: rider.km ?? null, surge }
  })
  if (result.outcome === 'offered') log.info('offer created', { orderId, ...result })
  return result
}

async function retryLater(pool, orderId, rev) {
  return tx(pool, async c => {
    const { order, task } = await lockOrderAndTask(c, orderId)
    if (order?.status !== 'READY' || task?.rev !== rev || task.kind !== 'match') return { outcome: 'stale' }
    await c.query(RETRY, [orderId, rev])
    return { outcome: 'waiting' }
  })
}

// ---------------------------------------------------------------- expire

// An expiry job, delayed until the offer's deadline. If the rider has not accepted, the offer
// becomes EXPIRED (kept as history) and the order gets a fresh match task, due now.
export async function expire(deps, { orderId, rev }) {
  const result = await tx(deps.pool, async c => {
    const { order, task } = await lockOrderAndTask(c, orderId)
    if (order?.status !== 'READY' || task?.rev !== rev || task.kind !== 'expire') return { outcome: 'stale' }
    // Discover the rider, then lock rider and offer (in that order) and check again.
    const { rows: [found] } = await c.query('SELECT rider_id FROM offers WHERE id = $1', [task.offer_id])
    await c.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [found.rider_id])
    const { rows: [offer] } = await c.query(
      `SELECT state, rider_id, clock_timestamp() >= expires_at AS due
       FROM offers WHERE id = $1 AND order_id = $2 FOR UPDATE`, [task.offer_id, orderId])
    if (offer?.state !== 'OPEN' || offer.rider_id !== found.rider_id) {
      log.warn('expiry task without an open offer', { orderId }) // impossible by construction
      return { outcome: 'stale' }
    }
    if (!offer.due) {
      await handBack(c, orderId) // the timer fired before the database deadline
      return { outcome: 'early' }
    }
    await c.query("UPDATE offers SET state = 'EXPIRED' WHERE id = $1", [task.offer_id])
    await event(c, orderId, 'expired', offer.rider_id)
    const replaced = await c.query(REMATCH, [orderId, rev, task.offer_id])
    if (replaced.rowCount !== 1) throw new Error('dispatch task changed while locked') // rolls back
    return { outcome: 'expired', offerId: task.offer_id, riderId: offer.rider_id }
  })
  if (result.outcome === 'expired') log.info('offer expired', { orderId, ...result })
  return result
}

// ---------------------------------------------------------------- rider inbox and tap

// The rider's OPEN offers that are still inside their window, soonest deadline first.
export async function inbox({ pool }, riderId) {
  const { rows } = await pool.query(
    `SELECT f.id, f.order_id, f.expires_at, f.distance_km, f.surge, o.pickup_lat, o.pickup_lng,
            ceil(extract(epoch FROM f.expires_at - clock_timestamp()))::int AS seconds_left
     FROM offers f JOIN orders o ON o.id = f.order_id
     WHERE f.rider_id = $1 AND f.state = 'OPEN' AND f.expires_at > clock_timestamp()
     ORDER BY f.expires_at`, [riderId])
  return rows.map(r => ({
    offer_id: r.id,
    order_id: r.order_id,
    expires_at: r.expires_at.toISOString(),
    seconds_left: r.seconds_left, // from the database clock, so a wrong phone clock cannot mislead
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    distance_km: r.distance_km === null ? null : Math.round(r.distance_km * 100) / 100, // rider -> pickup
    surge: r.surge,
  }))
}

// Like candidates(): PostgreSQL time read BEFORE asking Redis, plus the TTL left AFTER, so the
// deadline is never later than the rider's real presence expiry. null when the rider is offline.
async function presenceDeadline({ pool, redis, config }, riderId) {
  const { rows: [{ t }] } = await pool.query('SELECT clock_timestamp() AS t')
  const ttl = await redis.pttl(keys(config.ns).live(riderId))
  return ttl > 0 ? new Date(t.getTime() + ttl) : null
}

const offline = () => conflict('rider_offline',
  'Your last location is more than 60 seconds old. Send a location ping, then accept again.')

// A rider taps "accept". Returns the order row (now with rider_id). The order stays READY:
// accepting is separate from collecting the food (PICKED_UP).
export async function accept(deps, riderId, offerId) {
  const { pool } = deps
  // 1. A plain read to find the order. Another rider's offer looks exactly like a missing one.
  const { rows: [found] } = await pool.query(
    'SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId])
  if (!found) throw notFound('Offer not found')
  const orderId = found.order_id
  const liveUntil = await presenceDeadline(deps, riderId)
  if (!liveUntil) throw offline()

  const row = await tx(pool, async c => {
    // 2. Lock order, task, rider and offer, in the global order.
    const { order, task } = await lockOrderAndTask(c, orderId)
    await c.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [riderId])
    await c.query('SELECT 1 FROM offers WHERE id = $1 FOR UPDATE', [offerId])
    // 3. The guarded update alone decides; it must change exactly one row.
    const armed = task?.kind === 'expire' && task.offer_id === offerId
    const { rows: [accepted] } = armed
      ? await c.query(ACCEPT, [orderId, riderId, offerId, liveUntil])
      : { rows: [] }
    if (!accepted) throw await refusal(c, order, offerId, liveUntil)
    // 4. Assigned: the expiry task is no longer needed (a queued expiry job will find nothing).
    await c.query('DELETE FROM dispatch_tasks WHERE order_id = $1', [orderId])
    await event(c, orderId, 'assignment', riderId)
    return orderRow(c, orderId)
  })
  log.info('offer accepted', { orderId, offerId, riderId })
  await notifyOrder(deps, orderId) // after COMMIT: tracking streams re-read the order
  return row
}

// Why the guarded update changed nothing, for a precise 409. The rows are locked, so this
// read sees exactly what the update saw (apart from the clock, which only moves forward).
async function refusal(c, order, offerId, liveUntil) {
  const { rows: [f] } = await c.query(
    `SELECT state, clock_timestamp() >= expires_at AS late, clock_timestamp() >= $2::timestamptz AS silent
     FROM offers WHERE id = $1`, [offerId, liveUntil])
  if (f.state === 'ACCEPTED') return conflict('offer_closed', 'You already accepted this offer')
  if (f.state === 'EXPIRED' || (f.state === 'OPEN' && f.late)) {
    return conflict('offer_expired', `This offer expired: offers must be accepted within ${OFFER_SECONDS} seconds`)
  }
  if (f.state === 'CANCELLED' || order?.status === 'CANCELLED') return conflict('offer_closed', 'This order was cancelled')
  if (f.state === 'FINISHED') return conflict('offer_closed', 'This order was already delivered')
  if (f.silent) return offline()
  return conflict('offer_closed', 'This offer is no longer available')
}
