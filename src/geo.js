// Rider locations live in Redis only. PostgreSQL decides WHO OWNS an order; Redis answers
// "who is near this restaurant right now?". Keys, under the deployment prefix ns:
//   <ns>:geo         GEO sorted set: the latest point of every rider who has pinged
//   <ns>:live:<id>   {"lat","lng","at"} with a 60 s expiry: the rider's presence
//   <ns>.gps         Pub/Sub channel: a rider ID after each ping (wakes tracking streams)
// A silent rider's point stays in the GEO set for a while, but the presence key expires after
// 60 s and every read checks it. Stale members are removed in small atomic batches.
import { HttpError } from './errors.js'
import { log } from './log.js'

export const PRESENCE_MS = 60_000 // the brief: riders silent for 60 seconds go offline
export const RADIUS_KM = 5 // dispatch search radius (an implementation choice)

export const keys = ns => ({
  geo: ns + ':geo',
  live: id => `${ns}:live:${id}`,
  gps: ns + '.gps',
})

// One ping = three commands in one MULTI/EXEC, so no other client sees a half-applied ping.
// MULTI is not a rollback: a failed command does not undo the others, so every reply is checked.
// `at` is the SERVER's receipt time: a rider's phone clock is never trusted for freshness.
export async function ping({ redis, config }, riderId, { lat, lng }, at = Date.now()) {
  const k = keys(config.ns)
  const replies = await redis.multi()
    .geoadd(k.geo, lng, lat, riderId) // longitude first, as Redis expects
    .set(k.live(riderId), JSON.stringify({ lat, lng, at }), 'PX', PRESENCE_MS)
    .publish(k.gps, riderId)
    .exec()
  if (!replies) throw new Error('GPS transaction aborted')
  for (const [error] of replies) if (error) throw error
  return { at, onlineUntil: at + PRESENCE_MS }
}

// HTTP-facing wrapper: any Redis failure becomes a retryable 503 (the rider app simply sends
// the next ping), and coordinates never reach the log.
export async function recordPing(deps, riderId, point) {
  try {
    return await ping(deps, riderId, point)
  } catch (err) {
    log.warn('gps write failed', { riderId, code: err.code ?? err.name })
    throw new HttpError(503, 'location_unavailable', 'The location could not be stored. Retry the ping.')
  }
}

// The rider's latest point and whether they are online, or null after 60 s of silence.
export async function lastLocation({ redis, config }, riderId) {
  const raw = await redis.get(keys(config.ns).live(riderId))
  return raw ? { ...JSON.parse(raw), online: true } : null
}

// Riders within `km` of a point (the restaurant), nearest first, who pinged in the last 60 s.
// The whole radius is searched, not the nearest N: the nearest ten may all be busy, and
// capacity is decided later in PostgreSQL. Each result carries a conservative liveUntil:
// PostgreSQL's clock read BEFORE the search plus the TTL left AFTER it, so it is never later
// than the real expiry. Dispatch (Day 3) passes it into SQL and compares it after lock waits.
export async function candidates(deps, from, km = RADIUS_KM) {
  const { pool, redis, config } = deps
  const k = keys(config.ns)
  const { rows: [start] } = await pool.query('SELECT clock_timestamp() AS t')
  const hits = await redis.geosearch(k.geo, 'FROMLONLAT', from.lng, from.lat, 'BYRADIUS', km, 'km', 'ASC', 'WITHDIST')
  if (!hits.length) return []
  const pipeline = redis.pipeline()
  for (const [id] of hits) pipeline.pttl(k.live(id))
  const ttls = await pipeline.exec()

  const found = []
  const stale = []
  for (const [i, [id, distance]] of hits.entries()) {
    const [err, ttl] = ttls[i]
    if (err) throw err
    // PTTL: milliseconds left, -2 when the key is gone (silent > 60 s), -1 when it never expires.
    if (ttl > 0) found.push({ id, km: Number(distance), liveUntil: new Date(start.t.getTime() + ttl) })
    else stale.push(id)
  }
  if (stale.length) {
    // Housekeeping only: correctness never depends on it, so a failure is logged and ignored.
    await dropStale(deps, stale).catch(err => log.warn('gps cleanup failed', { code: err.code ?? err.name }))
  }
  return found.sort((a, b) => a.km - b.km || a.id.localeCompare(b.id))
}

// Removes riders whose presence key is gone, as ONE atomic script per batch. Checking EXISTS
// and calling ZREM together means a rider who pings between our read and this cleanup can
// never be removed by mistake. KEYS lists every key the script touches.
const DROP_STALE = `
local removed = 0
for i, member in ipairs(ARGV) do
  if redis.call('EXISTS', KEYS[i + 1]) == 0 then
    removed = removed + redis.call('ZREM', KEYS[1], member)
  end
end
return removed`

export async function dropStale({ redis, config }, ids, batchSize = 100) {
  const k = keys(config.ns)
  let removed = 0
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize)
    removed += await redis.eval(DROP_STALE, batch.length + 1, k.geo, ...batch.map(k.live), ...batch)
  }
  return removed
}

// Walks the whole GEO set in small ZSCAN batches and drops offline riders, without blocking
// Redis. Meant for a periodic job (the worker, Day 3). The GEO key itself is never expired:
// that would wipe every rider at once.
export async function sweepStale(deps, batchSize = 200) {
  const k = keys(deps.config.ns)
  let cursor = '0'
  let removed = 0
  do {
    const [next, flat] = await deps.redis.zscan(k.geo, cursor, 'COUNT', batchSize)
    cursor = next
    const ids = flat.filter((_, i) => i % 2 === 0) // [member, score, member, score, ...]
    if (ids.length) removed += await dropStale(deps, ids)
  } while (cursor !== '0')
  return removed
}
