// Tracking: the ONE order view that GET /api/orders/:id, the live stream and the support
// assistant all return. It joins the order row (PostgreSQL: status, payment, assigned rider)
// with the assigned rider's latest point (Redis: a key that disappears after 60 s of silence).
import { loadOrder, orderView } from './orders.js'
import { lastLocation } from './geo.js'
import { etaSeconds } from './eta.js'
import { log } from './log.js'

export const CLOSED = new Set(['DELIVERED', 'CANCELLED'])
const iso = value => (value == null ? null : new Date(value).toISOString())

// Pure. `row` is an orderRow() result (it carries `now`, the database clock). `live` is the
// rider's presence record { lat, lng, at }, null when the rider has been silent for 60 s, or
// undefined when Redis could not be read (then the view says "unknown" rather than "offline").
// `route` is the rider's planned stops up to this order's drop-off, when they carry several.
export function view(row, live, route) {
  const closed = CLOSED.has(row.status)
  const assigned = Boolean(row.rider_id) && !closed
  const point = assigned && live ? { lat: live.lat, lng: live.lng } : null
  const seconds = assigned && live === undefined ? null : etaSeconds({
    status: row.status,
    paid: row.paid_at !== null,
    statusAt: row.status_at,
    now: row.now,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    assigned,
    rider: point,
    route,
  })
  const delivered = row.status === 'DELIVERED' ? row.status_at : null
  return {
    ...orderView(row),
    // Only the ASSIGNED rider's point, only while the order is open: a cancelled or delivered
    // order shows no GPS at all.
    rider_location: point && { ...point, online: true, last_seen: iso(live.at) },
    rider_online: assigned ? (live === undefined ? null : Boolean(live)) : null,
    eta_seconds: seconds,
    eta: delivered ? iso(delivered) : seconds === null ? null : iso(row.now.getTime() + seconds * 1000),
    delivered_at: iso(delivered),
  }
}

// Adds the live part to a row the caller already loaded and authorized. A Redis failure must
// not hide the order itself, so it degrades to "location unknown".
export async function present(deps, row) {
  if (!row.rider_id || CLOSED.has(row.status)) return view(row, null)
  let live
  try {
    live = await lastLocation(deps, row.rider_id)
  } catch (err) {
    log.warn('rider location unavailable', { orderId: row.id, code: err.code ?? err.name })
  }
  return view(row, live)
}

// 404 when the order does not exist, 403 when it belongs to someone else, else the view.
export async function readOrder(deps, actor, orderId) {
  return present(deps, await loadOrder(deps.pool, actor, orderId))
}
