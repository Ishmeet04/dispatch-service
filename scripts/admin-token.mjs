// Trusted local command: create an admin actor and print a short-lived admin token.
// Admins are NEVER created over HTTP (the evaluation fixture cannot make one).
// Usage: npm run admin-token -- [lifetime, default 1h, e.g. 15m, 12h, 7d]
import { randomUUID } from 'node:crypto'
import { loadConfig } from '../src/config.js'
import { createPool } from '../src/db.js'
import { issue } from '../src/auth.js'

const lifetime = process.argv[2] ?? '1h'
if (!/^\d{1,3}[smhd]$/.test(lifetime)) {
  console.error('Lifetime looks like 15m, 1h or 7d')
  process.exit(2)
}
const config = loadConfig()
const pool = createPool(config, { max: 1 })
try {
  const id = randomUUID()
  await pool.query("INSERT INTO actors (id, role, lat, lng) VALUES ($1, 'admin', 0, 0)", [id])
  const token = issue(id, 'admin', config.jwtSecret, lifetime)
  console.log(JSON.stringify({ id, role: 'admin', expires_in: lifetime, token }, null, 2))
} finally {
  await pool.end()
}
