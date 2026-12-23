// Each point is {lat, lng} in degrees. The result is a straight-line distance.
export function km(a, b) {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLng = (b.lng - a.lng) * rad
  const h = Math.sin(dLat/2) ** 2 +
    Math.cos(a.lat*rad) * Math.cos(b.lat*rad) * Math.sin(dLng/2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)))
}
export function remainingSeconds(distanceKm, stops) {
  return Math.ceil(180 * distanceKm) + 45 * stops
}
