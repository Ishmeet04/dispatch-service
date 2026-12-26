// Travel-time assumptions for this exercise. They are transparent estimates, not road routing:
//   20 km/h          -> 3600 / 20 = 180 seconds per kilometre (straight line)
//   45 s per stop    -> service time at each remaining pickup or hand-off
//   1200 s           -> preparation + dispatch allowance inside the promised time
export const SECONDS_PER_KM = 180
export const STOP_SECONDS = 45
export const PROMISE_BASE_SECONDS = 1200

const EARTH_RADIUS_KM = 6371
const RAD = Math.PI / 180

// Great-circle (haversine) distance in kilometres between two { lat, lng } points.
export function km(a, b) {
  const dLat = (b.lat - a.lat) * RAD
  const dLng = (b.lng - a.lng) * RAD
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, h)))
}

// Seconds from order creation to the promised delivery time. Saved once on the order.
export function promiseSeconds(pickup, drop) {
  return Math.ceil(PROMISE_BASE_SECONDS + SECONDS_PER_KM * km(pickup, drop))
}

// ---------------------------------------------------------------- live ETA (workbook p. 22)

export const DISPATCH_SECONDS = 180 // allowance to find a rider, while no rider is assigned yet
// Kitchen time still allowed at each stage, counted from the moment the stage began.
export const PREP_SECONDS = Object.freeze({ PLACED: 840, ACCEPTED: 720, READY: 0 })

// Riding from `start` through `stops` in order: 180 s per km over the whole path, rounded up
// once, plus 45 s of service at every stop (the pickup counter, the customer's door).
export function tripSeconds(start, stops) {
  let at = start
  let distance = 0
  for (const stop of stops) {
    distance += km(at, stop)
    at = stop
  }
  return Math.ceil(SECONDS_PER_KM * distance) + STOP_SECONDS * stops.length
}

// Seconds until the food reaches the customer, or null when there is no honest estimate.
// Every input comes from one read: `now` and `statusAt` are database times (Dates), `rider` is
// the assigned rider's latest point (null after 60 s of silence) and `route` lists the stops
// still ahead up to and including this order's drop-off (default: this order alone).
//   unpaid or cancelled   null: nothing is being prepared or carried
//   paid, no rider        kitchen time left + 180 s to dispatch + 90 s of stops + direct ride
//   assigned, READY       rider -> pickup -> customer, plus both stops
//   PICKED_UP             rider -> customer, plus the hand-off
//   rider silent          null: the assignment stays, but a stale point would mislead
//   DELIVERED             0
export function etaSeconds({ status, paid, statusAt, now, pickup, drop, assigned, rider, route }) {
  if (status === 'DELIVERED') return 0
  if (status === 'CANCELLED' || !paid) return null
  if (!assigned) {
    const elapsed = Math.max(0, (now - statusAt) / 1000)
    const kitchen = Math.max(0, PREP_SECONDS[status] - elapsed)
    return Math.ceil(kitchen + DISPATCH_SECONDS + 2 * STOP_SECONDS + SECONDS_PER_KM * km(pickup, drop))
  }
  if (!rider) return null
  return tripSeconds(rider, route ?? (status === 'READY' ? [pickup, drop] : [drop]))
}
