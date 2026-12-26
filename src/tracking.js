// Tracking: the ONE order view that GET /api/orders/:id, the live stream and the support
// assistant all return. It joins the order row (PostgreSQL: status, payment, assigned rider)
// with the assigned rider's latest point (Redis: a key that disappears after 60 s of silence).
import { loadOrder, orderView } from './orders.js'
import { lastLocation } from './geo.js'
import { etaSeconds } from './eta.js'
import { planRoute, riderJobs, stopsUntil } from './route.js'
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
  return view(row, live, live ? await routeTo(deps, row, live) : undefined)
}

// Batching (bonus): when the rider carries other orders too, this customer's ETA follows the
// rider's planned route up to this drop-off. undefined means "this order alone".
async function routeTo({ pool }, row, live) {
  const { jobs } = await riderJobs(pool, row.rider_id)
  if (jobs.length < 2) return undefined
  return stopsUntil(planRoute({ lat: live.lat, lng: live.lng }, jobs), row.id) ?? undefined
}

// 404 when the order does not exist, 403 when it belongs to someone else, else the view.
export async function readOrder(deps, actor, orderId) {
  return present(deps, await loadOrder(deps.pool, actor, orderId))
}

// ---------------------------------------------------------------- live stream (pp. 23 and 31)
//
// GET /api/orders/:id/track keeps one HTTP response open and writes Server-Sent Events:
//   snapshot  the whole current view: first frame, after a reconnect's replay, and when the
//             order changes without a status change (payment recorded, rider assigned)
//   status    a lifecycle change from the events table, `id:` = its seq. The newest one
//             carries the current view; replayed older ones say historical: true, no GPS
//   location  the assigned rider moved, went silent or came back, or their route changed
//             (another order on the same bike was picked up): the current view, no id
// Notifications only say "something changed": every frame is built from a fresh read, so a
// lost notification costs at most one 5-second refresh, never a wrong frame.

// One SSE frame. Durable frames carry the event seq as their id; GPS frames carry none.
export function encode(kind, seq, data) {
  const id = seq == null ? '' : `id: ${seq}\n`
  return `${id}event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`
}

// Last-Event-ID is client input: digits only, else the client is treated as new.
export function lastEventId(value) {
  return typeof value === 'string' && /^\d{1,15}$/.test(value.trim()) ? Number(value.trim()) : null
}

// ONE statement, so the order, its assigned rider and the new events come from a single
// snapshot. $2 is the client's cursor (null for a new client, which needs no history).
const CHANGES = `
SELECT o.*, f.rider_id, clock_timestamp() AS now,
  (SELECT coalesce(max(seq), 0) FROM events WHERE order_id = o.id) AS last_seq,
  (SELECT coalesce(json_agg(json_build_object(
            'seq', e.seq, 'kind', e.kind, 'status', e.status, 'at', e.happened_at) ORDER BY e.seq), '[]')
     FROM (SELECT * FROM events
           WHERE order_id = o.id AND $2::bigint IS NOT NULL AND seq > $2::bigint
             AND kind IN ('status', 'payment', 'assignment')
           ORDER BY seq LIMIT 50) e) AS changes
FROM orders o
LEFT JOIN offers f ON f.order_id = o.id AND f.state IN ('ACCEPTED', 'FINISHED')
WHERE o.id = $1`

// A replayed status frame: what happened and when, but never a past position.
const historical = (orderId, e) => ({
  id: orderId, status: e.status, happened_at: e.at, historical: true, rider_location: null, eta_seconds: null,
})
// With a rider point, the ETA moves only when the point or the rider's route changes.
const gpsOf = v => JSON.stringify([v.rider_location, v.rider_online, v.rider_location ? v.eta_seconds : null])

// The per-stream reader. It keeps the cursor and the rider binding private to the stream.
function streamReader(deps, orderId, since, wake) {
  let cursor = since
  let first = true
  let rider = null
  let unbindRider = () => {}
  let sentGps = null

  async function readNext() {
    const { rows: [row] } = await deps.pool.query(CHANGES, [orderId, cursor])
    if (!row) return { frames: [], terminal: true }
    const lastSeq = Number(row.last_seq)
    if (cursor !== null && cursor > lastSeq) cursor = lastSeq // an ID from the future: ignore it
    const closed = CLOSED.has(row.status)

    // Bind to the assigned rider's GPS notifications, then read once more, so a ping that
    // arrived between this read and the binding is not missed (workbook p. 23).
    const assigned = row.rider_id && !closed ? row.rider_id : null
    let more = false
    if (assigned !== rider) {
      unbindRider()
      unbindRider = assigned ? deps.tracker.onRider(assigned, wake) : () => {}
      rider = assigned
      more = Boolean(assigned)
    }

    const current = await present(deps, row)
    const frames = []
    const statuses = row.changes.filter(e => e.kind === 'status')
    let sentCurrent = false
    statuses.forEach((e, i) => {
      // Live: the newest status change carries the current view. On a reconnect's first read,
      // every replayed change is historical and the snapshot below carries the current view.
      const isCurrent = !first && i === statuses.length - 1 && e.status === row.status
      frames.push(encode('status', e.seq, isCurrent ? current : historical(orderId, e)))
      sentCurrent ||= isCurrent
    })
    const newCursor = row.changes.length ? row.changes.at(-1).seq : first && cursor === null ? lastSeq : cursor
    if (first || (!sentCurrent && row.changes.length)) {
      frames.push(encode('snapshot', newCursor, current))
      sentCurrent = true
    }
    if (sentCurrent) sentGps = gpsOf(current)
    else if (gpsOf(current) !== sentGps) {
      frames.push(encode('location', null, current))
      sentGps = gpsOf(current)
    }
    cursor = Math.max(cursor ?? 0, newCursor)
    first = false
    return { frames, terminal: closed, more }
  }
  return { readNext, unbind: () => unbindRider() }
}

// Drives one stream (workbook p. 31): a single reader at a time, woken by notifications and a
// 5-second refresh. If the client reads slowly, write() returns false: stop until 'drain',
// and drop a client that stays stalled for 30 s. An idle stream gets a comment every 15 s so
// proxies keep it open. Returns stop(), used on shutdown.
export function pump(res, readNext, bind, { refreshMs = 5_000, heartbeatMs = 15_000, stallMs = 30_000 } = {}) {
  let busy = false
  let dirty = false
  let blocked = false
  let closed = false
  let blockedSince = 0
  let lastWrite = Date.now()
  let unbind = () => {}
  const timer = setInterval(tick, refreshMs)

  function cleanup() {
    if (closed) return
    closed = true
    clearInterval(timer)
    res.off('drain', drain)
    unbind()
  }
  function write(text) {
    lastWrite = Date.now()
    if (!res.write(text)) {
      blocked = true
      blockedSince = Date.now()
      res.once('drain', drain)
    }
  }
  function drain() {
    blocked = false
    wake()
  }
  function tick() {
    if (blocked && Date.now() - blockedSince > stallMs) {
      cleanup()
      res.destroy()
      return
    }
    if (!blocked && Date.now() - lastWrite >= heartbeatMs) write(': keep-alive\n\n')
    wake()
  }
  function wake() {
    dirty = true
    if (!busy && !blocked && !closed) void flush()
  }
  async function flush() {
    busy = true
    try {
      while (dirty && !closed && !blocked) {
        dirty = false
        const { frames, terminal, more } = await readNext()
        if (closed || res.destroyed) return cleanup()
        if (frames.length) write(frames.join(''))
        if (terminal) {
          cleanup()
          res.end()
          return
        }
        if (more) dirty = true
      }
    } catch (err) {
      log.warn('tracking stream failed', { code: err.code ?? err.name })
      cleanup()
      res.destroy()
    } finally {
      busy = false
    }
  }

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-cache, no-transform',
    'X-Accel-Buffering': 'no', // nginx-style proxies: do not buffer the stream
  })
  res.once('close', cleanup)
  res.flushHeaders()
  write('retry: 3000\n\n') // EventSource clients reconnect after 3 s
  unbind = bind(wake)
  wake()
  return function stop() {
    if (closed) return
    cleanup()
    res.end()
  }
}

// Opens the stream for an order the caller has ALREADY authorized (a JSON 403 must be sent
// before any SSE header). `since` is the validated Last-Event-ID, or null.
export function openStream(deps, res, orderId, since) {
  let wakeStream = () => {}
  const reader = streamReader(deps, orderId, since, () => wakeStream())
  let untrack = () => {}
  const stop = pump(res, reader.readNext, wake => {
    wakeStream = wake
    const unbindOrder = deps.tracker.onOrder(orderId, wake)
    return () => {
      unbindOrder()
      reader.unbind()
      untrack()
    }
  })
  untrack = deps.tracker.track(stop)
}

// One Pub/Sub subscriber per API process (a subscribed connection can run nothing else).
// Two Maps from an order or rider ID to the wake functions of the local streams that care.
export function createTracker({ redis, config }) {
  const ordersChannel = config.ns + '.orders'
  const gpsChannel = config.ns + '.gps'
  const orders = new Map()
  const riders = new Map()
  const streams = new Set()
  const subscriber = redis.duplicate()
  subscriber.on('error', err => log.warn('subscriber error', { code: err.code ?? err.name }))
  // On every (re)connect: SUBSCRIBE is idempotent, and a missed message is repaired by the
  // streams' 5-second refresh.
  subscriber.on('ready', () => {
    subscriber.subscribe(ordersChannel, gpsChannel)
      .catch(err => log.warn('subscribe failed', { code: err.code ?? err.name }))
  })
  subscriber.on('message', (channel, id) => {
    const map = channel === ordersChannel ? orders : channel === gpsChannel ? riders : null
    for (const wake of map?.get(id) ?? []) wake()
  })

  function listen(map, id, wake) {
    let set = map.get(id)
    if (!set) map.set(id, (set = new Set()))
    set.add(wake)
    return () => {
      set.delete(wake)
      if (!set.size && map.get(id) === set) map.delete(id) // no empty sets left behind
    }
  }

  return {
    onOrder: (id, wake) => listen(orders, id, wake),
    onRider: (id, wake) => listen(riders, id, wake),
    track(stop) {
      streams.add(stop)
      return () => streams.delete(stop)
    },
    sizes: () => ({ orders: orders.size, riders: riders.size, streams: streams.size }),
    // Shutdown: end every open stream (clients reconnect elsewhere), then drop the subscriber.
    async close() {
      for (const stop of [...streams]) stop()
      await subscriber.quit().catch(() => subscriber.disconnect())
    },
  }
}
