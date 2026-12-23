// Orders: idempotent placement and the authorized read model.
import { createHash } from 'node:crypto'
import { tx } from './db.js'
import { HttpError, conflict, forbidden, notFound } from './errors.js'
import { promiseSeconds } from './eta.js'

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
const ORDER_ROW = `
SELECT o.*, f.rider_id
FROM orders o
LEFT JOIN offers f ON f.order_id = o.id AND f.state IN ('ACCEPTED', 'FINISHED')
WHERE o.id = $1`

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
