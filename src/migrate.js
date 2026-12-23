// Apply migrations/NNN_name.sql in order, each exactly once, recording it in
// schema_migrations. An advisory lock makes a second concurrent deploy wait instead of
// applying the same file twice. Each file runs in its own transaction.
import { readdir, readFile } from 'node:fs/promises'

const DIR = new URL('../migrations/', import.meta.url)
const LOCK = "hashtext('tomato-live:migrations')"

export async function migrate(pool, { onApplied = () => {} } = {}) {
  const client = await pool.connect()
  try {
    await client.query(`SELECT pg_advisory_lock(${LOCK})`)
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`)
    const { rows } = await client.query('SELECT version FROM schema_migrations')
    const done = new Set(rows.map(r => r.version))
    const files = (await readdir(DIR)).filter(f => /^\d{3}_[\w-]+\.sql$/.test(f)).sort()
    const applied = []
    for (const file of files) {
      if (done.has(file)) continue
      const sql = await readFile(new URL(file, DIR), 'utf8')
      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file])
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK')
        throw new Error(`Migration ${file} failed: ${err.message}`, { cause: err })
      }
      applied.push(file)
      onApplied(file)
    }
    return applied
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${LOCK})`).catch(() => {})
    client.release()
  }
}
