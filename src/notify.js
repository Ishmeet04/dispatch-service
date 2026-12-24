// Best-effort wake-ups for tracking streams, sent only AFTER a transaction commits.
// PostgreSQL stays the source of truth: a notification is a prompt to re-read the order, and
// a lost one is repaired by the stream's periodic refresh (Day 4). So a failed publish is
// logged, never thrown: the change it announces is already committed.
import { log } from './log.js'

// Channel <ns>.orders carries an order ID. (<ns>.gps carries a rider ID; see geo.js.)
export async function notifyOrder({ redis, config }, orderId) {
  try {
    await redis.publish(config.ns + '.orders', orderId)
  } catch (err) {
    log.warn('order notification failed', { orderId, code: err.code ?? err.name })
  }
}
