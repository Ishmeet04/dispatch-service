// Liveness vs readiness.
//   GET /health -> the process is up (no dependencies; a load balancer can restart on failure)
//   GET /ready  -> PostgreSQL and Redis answer AND a worker is alive, each probed separately
//                  with a timeout, plus how far background dispatch work is behind

// The worker process refreshes this key every 5 s with a 15 s expiry (jobs.js). The API only
// reads it, so a live API cannot hide a stopped worker.
export const heartbeatKey = ns => ns + ':worker'

export function health(req, res) {
  res.json({ status: 'ok' })
}

async function probe(check, ms = 2000) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms)
  })
  try {
    await Promise.race([check(), timeout])
    return 'ok'
  } catch (err) {
    return ['timeout', 'missing'].includes(err.message) ? err.message : 'down'
  } finally {
    clearTimeout(timer)
  }
}

// Tasks whose due time passed more than 5 s ago without a job handling them. A healthy worker
// keeps this at zero (a rider search that finds nobody re-arms itself every second); a stopped
// or overloaded worker makes it grow.
const BACKLOG = `
SELECT count(*)::int AS overdue_tasks,
       coalesce(extract(epoch FROM clock_timestamp() - min(due_at)), 0)::float8 AS oldest_overdue_seconds
FROM dispatch_tasks WHERE due_at < clock_timestamp() - interval '5 seconds'`

export function readiness({ pool, redis, config }) {
  return async function ready(req, res) {
    const [database, cache, worker] = await Promise.all([
      probe(() => pool.query('SELECT 1')),
      probe(() => redis.ping()),
      probe(async () => {
        if (await redis.pttl(heartbeatKey(config.ns)) <= 0) throw new Error('missing')
      }),
    ])
    const checks = { database, redis: cache, worker }
    const ok = Object.values(checks).every(state => state === 'ok')
    let dispatch = null
    if (database === 'ok') {
      const { rows: [backlog] } = await pool.query(BACKLOG).catch(() => ({ rows: [null] }))
      dispatch = backlog && { ...backlog, oldest_overdue_seconds: Math.round(backlog.oldest_overdue_seconds) }
    }
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'unavailable', checks, dispatch })
  }
}
