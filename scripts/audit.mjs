// Dispatch audit, read-only. Run it after a simulator run, or against the deployment's
// database, to prove from stored data what the simulator only observed from outside:
//   1. no order was ever accepted by two riders (offers and assignment events agree)
//   2. right now: no order has two live offers and no rider holds more than their capacity
//   3. history: every rider's load, replayed from the events table in order, never went above
//      their capacity at any moment, and every acceptance went to the rider holding the offer
// Usage: npm run audit -- [--since 2026-12-26T10:00:00Z]   (orders created from then on)
// Exits with code 1 when any check fails.
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../src/config.js'
import { createPool } from '../src/db.js'

const scope = "o.created_at >= coalesce($1::timestamptz, '-infinity')"

// Each query lists violations: zero rows means the check passed.
const QUERIES = {
  'one rider per order (offers)': `
    SELECT f.order_id, count(*) AS accepted_offers
    FROM offers f JOIN orders o ON o.id = f.order_id
    WHERE ${scope} AND f.accepted_at IS NOT NULL
    GROUP BY f.order_id HAVING count(*) > 1`,
  'one rider per order (events)': `
    SELECT e.order_id, count(*) AS assignments, count(DISTINCT e.rider_id) AS riders
    FROM events e JOIN orders o ON o.id = e.order_id
    WHERE ${scope} AND e.kind = 'assignment'
    GROUP BY e.order_id HAVING count(*) > 1`,
  'assignment event matches the accepted offer': `
    SELECT e.order_id, e.rider_id AS event_rider, f.rider_id AS offer_rider
    FROM events e JOIN orders o ON o.id = e.order_id
    LEFT JOIN offers f ON f.order_id = e.order_id AND f.accepted_at IS NOT NULL
    WHERE ${scope} AND e.kind = 'assignment' AND f.rider_id IS DISTINCT FROM e.rider_id`,
  'one live offer per order (now)': `
    SELECT f.order_id, count(*) AS live
    FROM offers f JOIN orders o ON o.id = f.order_id
    WHERE ${scope} AND f.state IN ('OPEN', 'ACCEPTED')
    GROUP BY f.order_id HAVING count(*) > 1`,
  'no rider over capacity (now)': `
    SELECT f.rider_id, count(*) AS live, r.capacity
    FROM offers f JOIN riders r ON r.id = f.rider_id
    WHERE f.state IN ('OPEN', 'ACCEPTED')
    GROUP BY f.rider_id, r.capacity HAVING count(*) > r.capacity`,
}

// Slot changes, in commit order per rider: every path that takes or frees a slot locks the
// rider row first and writes its event before committing, so for one rider seq order is
// commit order.
const HISTORY = `
  SELECT e.seq, e.order_id, e.kind, e.status, e.rider_id
  FROM events e JOIN orders o ON o.id = e.order_id
  WHERE ${scope} AND (e.kind IN ('offered', 'expired', 'assignment')
    OR (e.kind = 'status' AND e.status IN ('DELIVERED', 'CANCELLED')))
  ORDER BY e.seq`

const SUMMARY = `
  WITH scoped AS (SELECT o.* FROM orders o WHERE ${scope}),
  firsts AS (
    SELECT e.order_id,
      min(e.happened_at) FILTER (WHERE e.kind = 'status' AND e.status = 'READY') AS ready_at,
      min(e.happened_at) FILTER (WHERE e.kind = 'offered') AS offered_at,
      min(e.happened_at) FILTER (WHERE e.kind = 'assignment') AS accepted_at
    FROM events e JOIN scoped o ON o.id = e.order_id GROUP BY e.order_id)
  SELECT
    (SELECT count(*) FROM scoped)::int AS orders,
    (SELECT count(*) FROM scoped WHERE status = 'DELIVERED')::int AS delivered,
    (SELECT count(*) FROM scoped WHERE status = 'CANCELLED')::int AS cancelled,
    (SELECT count(*) FROM scoped WHERE status NOT IN ('DELIVERED', 'CANCELLED'))::int AS open,
    (SELECT count(*) FROM offers f JOIN scoped o ON o.id = f.order_id)::int AS offers,
    (SELECT count(*) FROM offers f JOIN scoped o ON o.id = f.order_id WHERE f.state = 'EXPIRED')::int AS expired_offers,
    (SELECT count(*) FROM offers f JOIN scoped o ON o.id = f.order_id WHERE f.surge)::int AS surge_offers,
    round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM offered_at - ready_at))::numeric, 3) AS ready_to_offer_p50_s,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM offered_at - ready_at))::numeric, 3) AS ready_to_offer_p95_s,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM accepted_at - ready_at))::numeric, 3) AS ready_to_accept_p95_s
  FROM firsts`

// Rebuilds each rider's load from history. An order has at most one live offer, so the event
// that frees it is the next 'expired', DELIVERED or CANCELLED of the same order.
export function replay(events, capacity) {
  const holder = new Map() // order -> { rider, accepted }
  const load = new Map() // rider -> live offers
  const carried = new Map() // rider -> accepted orders on the bike
  const peak = new Map()
  const peakCarried = new Map()
  const problems = []
  const bump = (map, top, rider, by) => {
    const n = (map.get(rider) ?? 0) + by
    map.set(rider, n)
    if (top) top.set(rider, Math.max(top.get(rider) ?? 0, n))
    return n
  }
  for (const e of events) {
    const held = holder.get(e.order_id)
    if (e.kind === 'offered') {
      if (held) problems.push(`seq ${e.seq}: order ${e.order_id} offered while rider ${held.rider} still held it`)
      holder.set(e.order_id, { rider: e.rider_id, accepted: false })
      const n = bump(load, peak, e.rider_id, 1)
      if (n > (capacity.get(e.rider_id) ?? 0)) problems.push(`seq ${e.seq}: rider ${e.rider_id} holds ${n} offers, capacity ${capacity.get(e.rider_id)}`)
    } else if (e.kind === 'assignment') {
      if (!held || held.rider !== e.rider_id) problems.push(`seq ${e.seq}: order ${e.order_id} accepted by a rider without its live offer`)
      else if (held.accepted) problems.push(`seq ${e.seq}: order ${e.order_id} accepted twice`)
      else {
        held.accepted = true
        bump(carried, peakCarried, e.rider_id, 1)
      }
    } else if (held) { // expired, DELIVERED or CANCELLED frees the slot
      if (e.rider_id && e.rider_id !== held.rider) problems.push(`seq ${e.seq}: order ${e.order_id} freed for rider ${e.rider_id}, but ${held.rider} held it`)
      if (e.kind === 'expired' && held.accepted) problems.push(`seq ${e.seq}: order ${e.order_id} expired after it was accepted`)
      holder.delete(e.order_id)
      bump(load, null, held.rider, -1)
      if (held.accepted) bump(carried, null, held.rider, -1)
    }
  }
  return { problems, load, peak, peakCarried }
}

async function main(pool, since) {
  const failures = []
  const results = {}
  for (const [name, sql] of Object.entries(QUERIES)) {
    const { rows } = await pool.query(sql, sql.includes('$1') ? [since] : [])
    results[name] = rows.length
    if (rows.length) failures.push(`${name}: ${rows.length} violation(s), first ${JSON.stringify(rows[0])}`)
  }
  const { rows: events } = await pool.query(HISTORY, [since])
  const { rows: riders } = await pool.query('SELECT id, capacity FROM riders')
  const capacity = new Map(riders.map(r => [r.id, r.capacity]))
  const history = replay(events, capacity)
  failures.push(...history.problems.slice(0, 20))

  // The replayed end state must equal the live offers stored now (same scope).
  const { rows: live } = await pool.query(`
    SELECT f.rider_id, count(*)::int AS n FROM offers f JOIN orders o ON o.id = f.order_id
    WHERE ${scope} AND f.state IN ('OPEN', 'ACCEPTED') GROUP BY f.rider_id`, [since])
  const stored = new Map(live.map(r => [r.rider_id, r.n]))
  for (const [rider, n] of history.load) {
    if ((stored.get(rider) ?? 0) !== n) failures.push(`rider ${rider}: replay ends with ${n} live offers, database has ${stored.get(rider) ?? 0}`)
  }
  for (const [rider, n] of stored) {
    if (!history.load.has(rider)) failures.push(`rider ${rider}: ${n} live offers with no offered event`)
  }

  const { rows: [summary] } = await pool.query(SUMMARY, [since])
  const peaks = [...history.peak.values()]
  const carriedPeaks = [...history.peakCarried.values()]
  console.log(JSON.stringify({
    since: since?.toISOString() ?? 'all',
    ...summary,
    events_replayed: events.length,
    riders_with_offers: history.peak.size,
    peak_live_offers_per_rider: peaks.length ? Math.max(...peaks) : 0,
    peak_orders_carried_per_rider: carriedPeaks.length ? Math.max(...carriedPeaks) : 0,
    riders_who_carried_two: carriedPeaks.filter(n => n >= 2).length,
    violations: results,
  }, null, 2))
  if (failures.length) {
    for (const f of failures) console.error('FAIL', f)
    console.error('AUDIT FAILED')
    process.exitCode = 1
  } else {
    console.log('AUDIT PASSED: no order had two riders, no rider went over capacity')
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf('--since')
  const since = at > 0 ? new Date(process.argv[at + 1]) : null
  if (since && Number.isNaN(since.getTime())) {
    console.error('--since needs an ISO time, for example 2026-12-26T10:00:00Z')
    process.exit(2)
  }
  const pool = createPool(loadConfig(), { max: 1 })
  try {
    await main(pool, since)
  } finally {
    await pool.end()
  }
}
