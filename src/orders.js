// Orders: idempotent placement, the lifecycle state machine and the authorized read model.
import { createHash } from 'node:crypto'
import { tx } from './db.js'
import { HttpError, conflict, forbidden, notFound } from './errors.js'
import { promiseSeconds } from './eta.js'
import { notifyOrder } from './notify.js'

// ---------------------------------------------------------------- placement

// The fingerprint covers what the customer ASKED for, rebuilt in a fixed shape and key
// order, so the same purchase hashes the same however the client ordered its JSON keys.
// Item order is preserved: a different order of items is a different request.
export function fingerprint(order) {
  const normalized = {
    restaurant_id: order.restaurantId,
    total_paise: order.totalPaise,
    items: order.items.map(i => ({
      id: i.id, name: i.name, quantity: i.quantity, price_paise: i.price_paise,
    })),
    delivery_location: order.drop ? { lat: order.drop.lat, lng: order.drop.lng } : null,
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

// One timestamp for created_at, status_at and the promise. ON CONFLICT DO NOTHING lets
// the UNIQUE (customer_id, idem_key) constraint decide which concurrent request wins.
const INSERT_ORDER = `
WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS ts)
INSERT INTO orders (customer_id, restaurant_id, idem_key, fingerprint, items, total_paise,
  pickup_lat, pickup_lng, drop_lat, drop_lng, created_at, status_at, promised_at)
SELECT $1::uuid, $2::uuid, $3::text, $4::text, $5::jsonb, $6::bigint,
  $7::float8, $8::float8, $9::float8, $10::float8, ts, ts, ts + make_interval(secs => $11::float8)
FROM instant
ON CONFLICT (customer_id, idem_key) DO NOTHING
RETURNING id`

// Returns { id, created }. created=false means this key was already used for the SAME
// request: the caller answers 200 with the original order instead of 201.
export async function placeOrder({ pool }, actor, order, idemKey) {
  const print = fingerprint(order)
  return tx(pool, async c => {
    const { rows: people } = await c.query(
      'SELECT id, role, lat, lng FROM actors WHERE id = ANY($1::uuid[])',
      [[actor.id, order.restaurantId]])
    const customer = people.find(p => p.id === actor.id && p.role === 'customer')
    const shop = people.find(p => p.id === order.restaurantId && p.role === 'restaurant')
    if (!customer) throw new HttpError(401, 'unknown_actor', 'This account no longer exists')
    if (!shop) throw new HttpError(422, 'unknown_restaurant', 'restaurant_id is not a restaurant')

    const pickup = { lat: shop.lat, lng: shop.lng }
    const drop = order.drop ?? { lat: customer.lat, lng: customer.lng }
    const inserted = await c.query(INSERT_ORDER, [
      actor.id, shop.id, idemKey, print, JSON.stringify(order.items), order.totalPaise,
      pickup.lat, pickup.lng, drop.lat, drop.lng, promiseSeconds(pickup, drop),
    ])
    if (inserted.rowCount === 1) {
      const id = inserted.rows[0].id
      await c.query("INSERT INTO events (order_id, kind, status) VALUES ($1, 'status', 'PLACED')", [id])
      return { id, created: true }
    }

    // Another request with this key won (maybe a millisecond ago, concurrently). The
    // conflicting INSERT waited for it to commit; this NEW statement takes a fresh
    // READ COMMITTED snapshot, so the winner's row is visible now.
    const { rows: [existing] } = await c.query(
      'SELECT id, fingerprint FROM orders WHERE customer_id = $1 AND idem_key = $2',
      [actor.id, idemKey])
    if (!existing) throw conflict('idempotency_retry', 'A request with this key was in flight. Retry it.')
    if (existing.fingerprint !== print) {
      throw conflict('idempotency_conflict', 'This Idempotency-Key was already used for a different order')
    }
    return { id: existing.id, created: false }
  })
}

// ---------------------------------------------------------------- read model

// LEFT JOIN, not JOIN: an order with no accepted offer must still be returned.
// OPEN invitations are not joined, so they stay private to the invited rider.
// `now` is the database clock at the same instant, for the ETA (see tracking.js).
const ORDER_ROW = `
SELECT o.*, f.rider_id, clock_timestamp() AS now
FROM orders o
LEFT JOIN offers f ON f.order_id = o.id AND f.state IN ('ACCEPTED', 'FINISHED')
WHERE o.id = $1`

// The row behind orderView(). Pass a transaction client to read what that transaction wrote.
export async function orderRow(db, id) {
  return (await db.query(ORDER_ROW, [id])).rows[0]
}

export function canAccess(actor, row) {
  switch (actor.role) {
    case 'admin': return true
    case 'customer': return row.customer_id === actor.id
    case 'restaurant': return row.restaurant_id === actor.id
    case 'rider': return row.rider_id === actor.id // only the ASSIGNED rider
    default: return false
  }
}

// 404 when absent, 403 when it exists but belongs to someone else.
export async function loadOrder(db, actor, id) {
  const { rows: [row] } = await db.query(ORDER_ROW, [id])
  if (!row) throw notFound('Order not found')
  if (!canAccess(actor, row)) throw forbidden('This order belongs to another account')
  return row
}

const iso = date => (date ? date.toISOString() : null)

export function orderView(row) {
  return {
    id: row.id,
    status: row.status,
    // pg returns bigint as a string. The CHECK bound keeps it below 2^53, so Number is exact.
    total: Number(row.total_paise) / 100,
    currency: 'INR',
    paid: row.paid_at !== null,
    rider_id: row.rider_id ?? null,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: row.items.map(i => ({
      ...(i.id !== null && { id: i.id }),
      ...(i.name !== null && { name: i.name }),
      quantity: i.quantity,
      ...(i.price_paise !== null && { price: i.price_paise / 100 }),
    })),
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    delivery_location: { lat: row.drop_lat, lng: row.drop_lng },
    created_at: iso(row.created_at),
    updated_at: iso(row.status_at),
    paid_at: iso(row.paid_at),
    promised_at: iso(row.promised_at),
  }
}

// ---------------------------------------------------------------- lifecycle

// The forward path. Every other move is illegal, apart from the cancellation windows below.
export const NEXT = Object.freeze({ PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED' })
const TERMINAL = new Set(['DELIVERED', 'CANCELLED'])
// Who may make each forward move. canAccess() already limits a restaurant to its own orders
// and a rider to the order they accepted, so "rider" here means the assigned rider.
const MOVERS = Object.freeze({
  ACCEPTED: ['restaurant', 'admin'],
  READY: ['restaurant', 'admin'],
  PICKED_UP: ['rider', 'admin'],
  DELIVERED: ['rider', 'admin'],
})
// Who may cancel, by current status. Once the food is READY the customer can no longer cancel;
// once it is PICKED_UP nobody can. These windows are choices for this implementation (the mock
// provider has no refund endpoint).
const CANCELLERS = Object.freeze({
  PLACED: ['customer', 'restaurant', 'admin'],
  ACCEPTED: ['customer', 'restaurant', 'admin'],
  READY: ['restaurant', 'admin'],
})
const WHO = { customer: 'the customer', restaurant: 'the restaurant', rider: 'the assigned rider', admin: 'an admin' }
const anyOf = roles => roles.map(role => WHO[role]).join(' or ')

// The whole rulebook as a pure function: null when `actor` may move `order` to `target`,
// otherwise the error to throw. Checked in this order (after ownership, see transition()):
//   1. is the move legal from the current status?   409 illegal_transition
//   2. is it this role's move to make?               403 forbidden
//   3. guards: payment recorded, rider assigned      409 payment_required / rider_not_assigned
// `order` needs { status, paid, rider_id }, where rider_id is the rider holding the accepted offer.
export function transitionError(actor, order, target) {
  const { status } = order
  if (TERMINAL.has(status)) return conflict('illegal_transition', `The order is already ${status}`)
  if (target === 'CANCELLED') {
    const roles = CANCELLERS[status]
    if (!roles) return conflict('illegal_transition', `A ${status} order can no longer be cancelled`)
    if (!roles.includes(actor.role)) return forbidden(`Only ${anyOf(roles)} can cancel a ${status} order`)
    return null
  }
  if (NEXT[status] !== target) {
    return conflict('illegal_transition', `Cannot move an order from ${status} to ${target} (next: ${NEXT[status]})`)
  }
  if (!MOVERS[target].includes(actor.role)) {
    return forbidden(`Only ${anyOf(MOVERS[target])} can move an order to ${target}`)
  }
  if (target === 'ACCEPTED' && !order.paid) {
    return conflict('payment_required', 'Successful payment required before the restaurant can accept')
  }
  if (target === 'PICKED_UP' && !order.rider_id) {
    return conflict('rider_not_assigned', 'No rider has accepted this order yet')
  }
  return null
}

// Changes an order's status in ONE transaction, then notifies tracking. Returns the new row.
// Locks follow the global order (workbook p. 8): order -> dispatch task -> rider -> offer.
// Every writer that touches an order's offers (dispatch, acceptance, expiry) takes the order
// lock first, so while we hold it the offers below cannot change.
export async function transition(deps, actor, orderId, target) {
  const row = await tx(deps.pool, async c => {
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])
    if (!order) throw notFound('Order not found')
    await c.query('SELECT 1 FROM dispatch_tasks WHERE order_id = $1 FOR UPDATE', [orderId])
    const { rows: offers } = await c.query(
      "SELECT id, rider_id, state FROM offers WHERE order_id = $1 AND state IN ('OPEN', 'ACCEPTED', 'FINISHED')",
      [orderId])
    const live = offers.find(f => f.state === 'OPEN' || f.state === 'ACCEPTED') // holds a rider slot
    const winner = offers.find(f => f.state === 'ACCEPTED' || f.state === 'FINISHED') // the assigned rider

    const current = { ...order, paid: order.paid_at !== null, rider_id: winner?.rider_id ?? null }
    if (!canAccess(actor, current)) throw forbidden('This order belongs to another account')
    const problem = transitionError(actor, current, target)
    if (problem) throw problem

    await c.query('UPDATE orders SET status = $2, status_at = clock_timestamp() WHERE id = $1', [orderId, target])
    if (target === 'READY') {
      // Transactional outbox: the "find a rider" request commits WITH the status, or not at
      // all. The worker's relay (relay.js) picks it up; rider search never runs inside HTTP.
      await c.query("INSERT INTO dispatch_tasks (order_id, kind, due_at) VALUES ($1, 'match', clock_timestamp())", [orderId])
    } else if (target !== 'ACCEPTED') {
      // PICKED_UP, DELIVERED or CANCELLED: the order needs no more dispatch work. A queued job
      // for the deleted task will find nothing and stop.
      await c.query('DELETE FROM dispatch_tasks WHERE order_id = $1', [orderId])
    }
    if (live && (target === 'DELIVERED' || target === 'CANCELLED')) {
      // Close the live offer to free the rider's slot: FINISHED keeps the delivery history,
      // CANCELLED also ends an invitation the rider has not answered yet.
      await c.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [live.rider_id])
      await c.query('SELECT 1 FROM offers WHERE id = $1 FOR UPDATE', [live.id])
      await c.query('UPDATE offers SET state = $2 WHERE id = $1',
        [live.id, target === 'DELIVERED' ? 'FINISHED' : 'CANCELLED'])
    }
    // The event names the rider involved: the carrier on PICKED_UP, and on DELIVERED or CANCELLED
    // the rider whose slot was just freed (also an invited rider who had not answered yet), so the
    // audit (scripts/audit.mjs) can replay every rider's load from history.
    const rider = target === 'PICKED_UP' ? current.rider_id
      : target === 'DELIVERED' || target === 'CANCELLED' ? live?.rider_id ?? null : null
    await c.query("INSERT INTO events (order_id, kind, status, rider_id) VALUES ($1, 'status', $2, $3)",
      [orderId, target, rider])
    // Read back through the same view query, inside the transaction, so the response shows
    // exactly what this transaction committed.
    return orderRow(c, orderId)
  })
  await notifyOrder(deps, orderId) // after COMMIT
  return row
}
