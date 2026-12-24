// Mock payment provider webhook: POST /api/payments/webhook.
//   1. Verify the signature over the EXACT bytes received (app.js keeps them as a Buffer).
//   2. Only then parse and validate the JSON.
//   3. Record the payment at most once, under the order's row lock. The order stays PLACED
//      and becomes paid; the restaurant accepts it afterwards (see transition() in orders.js).
import { createHmac, timingSafeEqual } from 'node:crypto'
import { tx } from './db.js'
import { HttpError, conflict, notFound, parse } from './errors.js'
import { log } from './log.js'
import { notifyOrder } from './notify.js'
import * as S from './schemas.js'

export const TOLERANCE_SECONDS = 300 // a signed request older (or newer) than 5 minutes is refused
const SIGNATURE = /^t=(\d{1,12}),\s*v1=([a-f0-9]{64})$/i

// The provider sends X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.
// Returns null when the signature is valid, otherwise a short reason for the log (the client
// only ever sees one generic 401). `now` is Unix seconds, passed in so tests can pin the clock.
export function signatureError(raw, header, secret, now) {
  const m = SIGNATURE.exec(header ?? '')
  if (!Buffer.isBuffer(raw) || !m) return 'malformed'
  // Signing the timestamp makes it tamper-proof, so this window bounds how long a captured
  // request can be replayed. Event IDs (below) stop replays inside the window.
  if (Math.abs(now - Number(m[1])) > TOLERANCE_SECONDS) return 'outside_tolerance'
  const expected = createHmac('sha256', secret).update(m[1] + '.').update(raw).digest()
  // Both sides are 32 bytes (the regex demands 64 hex digits). timingSafeEqual takes the same
  // time wherever the first difference is, so response timing cannot leak a correct prefix.
  return timingSafeEqual(expected, Buffer.from(m[2], 'hex')) ? null : 'mismatch'
}

// Express handler. Registered before express.json(), so req.body is a Buffer (or undefined).
export function paymentWebhook(deps) {
  return async function handlePaymentWebhook(req, res) {
    const now = Math.floor(Date.now() / 1000)
    const problem = signatureError(req.body, req.get('x-signature'), deps.config.webhookSecret, now)
    if (problem) {
      log.warn('payment webhook rejected', { requestId: req.id, reason: problem })
      throw new HttpError(401, 'invalid_signature', 'Webhook signature is missing, invalid or expired')
    }

    let body
    try {
      body = JSON.parse(req.body.toString('utf8'))
    } catch {
      throw new HttpError(400, 'bad_json', 'Request body is not valid JSON')
    }
    // A provider retries any non-2xx answer, so a signed event type this service does not use
    // is acknowledged and ignored: retrying it could never succeed.
    const { type } = parse(S.webhookEnvelope, body)
    if (type !== 'payment.succeeded') return res.json({ received: true, handled: false })

    const event = parse(S.paymentSucceeded, body)
    const { paidAt } = await recordPayment(deps, event)
    res.json({
      received: true, handled: true, event_id: event.id, order_id: event.orderId,
      paid_at: paidAt.toISOString(),
    })
  }
}

// Every delivery for one order queues on the order's row lock, so the checks below see the
// latest committed state. The constraints on payments are the backstop: event_id is the
// primary key and order_id is UNIQUE.
export async function recordPayment(deps, event) {
  const paidAt = await tx(deps.pool, async c => {
    const { rows: [order] } = await c.query(
      'SELECT status, total_paise, paid_at FROM orders WHERE id = $1 FOR UPDATE', [event.orderId])
    if (!order) throw notFound('Order not found')

    const seen = await c.query('SELECT 1 FROM payments WHERE event_id = $1', [event.id])
    if (seen.rowCount) throw conflict('duplicate_event', 'This payment event was already processed')
    if (order.paid_at) throw conflict('already_paid', 'This order is already paid')
    if (order.status !== 'PLACED') {
      throw conflict('order_not_payable', `A ${order.status} order cannot be paid`)
    }
    const total = Number(order.total_paise)
    if (event.amountPaise !== total) {
      throw conflict('amount_mismatch', `The amount does not match the order total (${total / 100})`)
    }

    // No row back means the same event ID was committed for ANOTHER order meanwhile:
    // that order's lock does not cover this one, but the primary key does.
    const { rows: [payment] } = await c.query(
      `INSERT INTO payments (event_id, order_id, amount_paise) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING paid_at`,
      [event.id, event.orderId, event.amountPaise])
    if (!payment) throw conflict('duplicate_event', 'This payment event was already processed')

    await c.query('UPDATE orders SET paid_at = $2 WHERE id = $1', [event.orderId, payment.paid_at])
    await c.query("INSERT INTO events (order_id, kind, status) VALUES ($1, 'payment', 'PLACED')", [event.orderId])
    return payment.paid_at
  })
  await notifyOrder(deps, event.orderId) // after COMMIT: never announce a change that could roll back
  return { paidAt }
}
