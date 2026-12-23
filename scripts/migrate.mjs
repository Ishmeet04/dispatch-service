// Apply pending migrations to DATABASE_URL.   Usage: npm run migrate
import pg from 'pg'
import { migrate } from '../src/migrate.js'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('Set DATABASE_URL first (see .env.example)')
  process.exit(2)
}
const pool = new pg.Pool({ connectionString: url, max: 1 })
try {
  const applied = await migrate(pool, { onApplied: file => console.log('applied', file) })
  console.log(applied.length ? `Done: ${applied.length} migration(s) applied` : 'Already up to date')
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
} finally {
  await pool.end()
}
