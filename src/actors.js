// POST /api/eval/actors: the evaluation fixture. app.js mounts it ONLY when
// ENABLE_EVAL === 'true'. It never creates admins: admin tokens come from the trusted
// local script (npm run admin-token), so no HTTP request can mint an admin.
import { randomUUID } from 'node:crypto'
import { tx } from './db.js'
import { issue } from './auth.js'

const GROUPS = [['riders', 'rider'], ['restaurants', 'restaurant'], ['customers', 'customer']]

export async function createActors({ pool, config }, spec) {
  const created = { riders: [], restaurants: [], customers: [] }
  const ids = []
  const roles = []
  for (const [group, role] of GROUPS) {
    for (let i = 0; i < spec[group]; i++) {
      const id = randomUUID()
      created[group].push(id)
      ids.push(id)
      roles.push(role)
    }
  }
  if (ids.length) {
    // All-or-nothing, and one multi-row INSERT per table however many actors are asked for.
    await tx(pool, async c => {
      await c.query(
        `INSERT INTO actors (id, role, lat, lng)
         SELECT a.id, a.role, $3::float8, $4::float8
         FROM unnest($1::uuid[], $2::text[]) AS a(id, role)`,
        [ids, roles, spec.near.lat, spec.near.lng])
      if (created.riders.length) {
        // A rider becomes visible to dispatch only after their first GPS ping (Redis).
        await c.query(
          'INSERT INTO riders (id, capacity) SELECT r.id, $2::smallint FROM unnest($1::uuid[]) AS r(id)',
          [created.riders, spec.rider_capacity])
      }
    })
  }
  const token = (id, role) => issue(id, role, config.jwtSecret)
  return {
    riders: created.riders.map(id => ({ id, token: token(id, 'rider'), capacity: spec.rider_capacity })),
    restaurants: created.restaurants.map(id => ({ id, token: token(id, 'restaurant') })),
    customers: created.customers.map(id => ({ id, token: token(id, 'customer') })),
  }
}
