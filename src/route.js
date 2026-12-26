// Bonus: two orders on one route (workbook p. 25). A rider who carries several orders follows
// ONE plan for all of them: the order of stops with the shortest ride. The rider sees the
// whole plan (GET /api/riders/:id/route); each customer only sees their own ETA, which counts
// the stops the rider makes before reaching them.
import { km, tripSeconds } from './eta.js'

// Exact search up to this many orders, a greedy heuristic above it (workbook p. 25).
export const EXACT_JOBS = 2

// The stops still ahead for one accepted order. READY: pickup, then drop-off. PICKED_UP: the
// food is already on the bike, so only the drop-off is left.
export function stopsOf(job) {
  const drop = { kind: 'drop', order_id: job.order_id, lat: job.drop.lat, lng: job.drop.lng }
  if (job.status === 'PICKED_UP') return [drop]
  return [{ kind: 'pickup', order_id: job.order_id, lat: job.pickup.lat, lng: job.pickup.lng }, drop]
}

// Kilometres from `from` to `to`. With no start point (the rider is silent) the first leg is
// unknown, so it counts as 0 and only the distances between stops decide the order.
const leg = (from, to) => (from ? km(from, to) : 0)

// Backtracking: at every step take the FIRST remaining stop of any order, so a pickup always
// comes before its drop-off. Two READY orders give 4! / (2! x 2!) = 6 legal sequences. A
// branch stops as soon as it is no shorter than the best complete route found so far; on a
// tie the first route found wins, so the earlier-accepted order goes first.
function exact(start, lists) {
  const next = lists.map(() => 0) // each order's first remaining stop
  const total = lists.reduce((n, list) => n + list.length, 0)
  const path = []
  let best = { km: Infinity, stops: [] }
  const search = (at, distance) => {
    if (distance >= best.km) return
    if (path.length === total) {
      best = { km: distance, stops: [...path] }
      return
    }
    lists.forEach((list, i) => {
      if (next[i] === list.length) return
      const stop = list[next[i]]
      next[i] += 1
      path.push(stop)
      search(stop, distance + leg(at, stop))
      path.pop()
      next[i] -= 1
    })
  }
  search(start, 0)
  return best
}

// Nearest feasible stop: repeatedly ride to the closest stop that is allowed next (the first
// remaining stop of some order). Fast, not always the shortest.
function greedy(start, lists) {
  const next = lists.map(() => 0)
  const stops = []
  let at = start
  let distance = 0
  for (;;) {
    let pick = -1
    let pickKm = Infinity
    lists.forEach((list, i) => {
      if (next[i] === list.length) return
      const d = leg(at, list[next[i]])
      if (d < pickKm) [pick, pickKm] = [i, d]
    })
    if (pick < 0) return { km: distance, stops }
    at = lists[pick][next[pick]]
    next[pick] += 1
    stops.push(at)
    distance += pickKm
  }
}

// The plan for a rider at `start` (null when silent) carrying `jobs`: { km, stops }, where km
// is the whole ride. `jobs` are { order_id, status, pickup, drop }, earliest accepted first.
export function planRoute(start, jobs) {
  const lists = jobs.map(stopsOf)
  return jobs.length <= EXACT_JOBS ? exact(start, lists) : greedy(start, lists)
}

// The stops up to and including this order's drop-off: what its customer waits for. null when
// the order is not on the plan.
export function stopsUntil(plan, orderId) {
  const end = plan.stops.findIndex(s => s.kind === 'drop' && s.order_id === orderId)
  return end < 0 ? null : plan.stops.slice(0, end + 1)
}

// The rider's open jobs: accepted offers whose order is READY or PICKED_UP, earliest accepted
// first, plus the database clock. Uses the one_live_slot index (rider_id, state ACCEPTED).
const JOBS = `
SELECT clock_timestamp() AS now,
       coalesce(json_agg(j ORDER BY j.accepted_at, j.order_id), '[]') AS jobs
FROM (SELECT o.id AS order_id, o.status, f.accepted_at,
             o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
      FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.state = 'ACCEPTED' AND o.status IN ('READY', 'PICKED_UP')) j`

export async function riderJobs(pool, riderId) {
  const { rows: [{ now, jobs }] } = await pool.query(JOBS, [riderId])
  return {
    now,
    jobs: jobs.map(j => ({
      order_id: j.order_id,
      status: j.status,
      pickup: { lat: j.pickup_lat, lng: j.pickup_lng },
      drop: { lat: j.drop_lat, lng: j.drop_lng },
    })),
  }
}

const round2 = n => Math.round(n * 100) / 100

// The rider's whole plan, for GET /api/riders/:id/route. `live` is the rider's presence record
// ({ lat, lng, at }): null when silent for 60 s, undefined when Redis could not be read.
// Without a position the order of stops is still planned, but the first leg, total_km's part
// of it and every ETA are unknown.
export function routeView(riderId, live, now, jobs) {
  const start = live ? { lat: live.lat, lng: live.lng } : null
  const plan = planRoute(start, jobs)
  const stops = plan.stops.map((stop, i) => {
    const seconds = start ? tripSeconds(start, plan.stops.slice(0, i + 1)) : null
    const from = i === 0 ? start : plan.stops[i - 1]
    return {
      seq: i + 1,
      kind: stop.kind,
      order_id: stop.order_id,
      lat: stop.lat,
      lng: stop.lng,
      km_from_previous: from ? round2(km(from, stop)) : null,
      eta_seconds: seconds,
      eta: seconds === null ? null : new Date(now.getTime() + seconds * 1000).toISOString(),
    }
  })
  return {
    rider_id: riderId,
    rider_location: start && { ...start, last_seen: new Date(live.at).toISOString() },
    rider_online: live === undefined ? null : Boolean(live),
    orders: jobs.length,
    total_km: round2(plan.km), // without a rider position: between the stops only
    eta_seconds: stops.length ? stops.at(-1).eta_seconds : null,
    stops,
  }
}
