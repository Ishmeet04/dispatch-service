// Use the same checked-out client throughout a transaction.
export async function tx(pool, work) {
  const c = await pool.connect()
  let discard = false
  try {
    await c.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    const result = await work(c)
    await c.query('COMMIT')
    return result
  } catch (err) {
    try { await c.query('ROLLBACK') } catch { discard = true }
    throw err
  } finally {
    c.release(discard)
  }
}
