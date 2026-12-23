// For a single Redis primary. Only pass validated actor IDs and coordinates.
export async function ping(redis, id, { lat, lng }, ns='tomato') {
  const result = await redis.multi()
    .geoadd(ns + ':geo', lng, lat, id)
    .set(ns + ':live:' + id, JSON.stringify({ lat, lng }), 'PX', 60000)
    .publish(ns + '.gps', id)
    .exec()
  if (!result) throw new Error('GPS transaction aborted')
  for (const [error] of result) if (error) throw error
}

export async function candidates(pool, redis, shop, ns='tomato', km=5) {
  const { rows: [start] } = await pool.query('SELECT clock_timestamp() AS t')
  const hits = await redis.geosearch(ns + ':geo', 'FROMLONLAT', shop.lng, shop.lat,
    'BYRADIUS', km, 'km', 'ASC', 'WITHDIST')
  if (!hits.length) return []
  const pipeline = redis.pipeline()
  for (const [id] of hits) pipeline.pttl(ns + ':live:' + id)
  const ttls = await pipeline.exec()
  const found = []
  for (const [i, [id, distance]] of hits.entries()) {
    const [err, ttl] = ttls[i]
    if (err) throw err
    if (ttl > 0) found.push({ id, km: Number(distance),
      liveUntil: new Date(start.t.getTime() + ttl) })
  }
  return found.sort((a, b) => a.km - b.km || a.id.localeCompare(b.id))
}
