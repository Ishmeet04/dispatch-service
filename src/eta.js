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
