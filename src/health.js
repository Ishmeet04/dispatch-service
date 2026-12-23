// Liveness vs readiness.
//   GET /health -> the process is up (no dependencies; a load balancer can restart on failure)
//   GET /ready  -> PostgreSQL and Redis answer, each probed separately with a timeout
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
    return err.message === 'timeout' ? 'timeout' : 'down'
  } finally {
    clearTimeout(timer)
  }
}

export function readiness({ pool, redis }) {
  return async function ready(req, res) {
    const [database, cache] = await Promise.all([
      probe(() => pool.query('SELECT 1')),
      probe(() => redis.ping()),
    ])
    const checks = { database, redis: cache }
    const ok = Object.values(checks).every(state => state === 'ok')
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'unavailable', checks })
  }
}
