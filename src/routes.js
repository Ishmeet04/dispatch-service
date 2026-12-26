// HTTP layer for /api: authenticate -> validate -> call a service -> shape the response.
// Business rules live in the service modules (orders.js, ...) so the BullMQ worker and the
// tests reuse them without HTTP. Express 5 forwards a thrown error to errorHandler.
import express from 'express'
import { authenticate, requireRole, requireSelfRider } from './auth.js'
import { HttpError, parse } from './errors.js'
import * as S from './schemas.js'
import { placeOrder, loadOrder, transition } from './orders.js'
import { present, readOrder, openStream, lastEventId } from './tracking.js'
import { recordPing, lastLocation } from './geo.js'
import { riderJobs, routeView } from './route.js'
import { log } from './log.js'
import { inbox, accept } from './dispatch.js'
import { ask, orderDelay, overdueOrders } from './support.js'
import { rateLimit } from './limits.js'

// A malformed ID cannot name an existing resource: answer 404 instead of a database error.
function idParam(value, what) {
  const result = S.uuid.safeParse(value)
  if (!result.success) throw new HttpError(404, 'not_found', `${what} not found`)
  return result.data
}

export function apiRouter(deps) {
  const router = express.Router()
  const auth = authenticate(deps.config.jwtSecret)
  const limit = group => rateLimit(deps, group) // token buckets (limits.js)

  // Place an order. The key makes a retried request return the original order.
  router.post('/orders', auth, requireRole('customer'), async (req, res) => {
    const rawKey = req.get('idempotency-key')
    if (!rawKey?.trim()) {
      throw new HttpError(400, 'idempotency_key_required',
        'Send an Idempotency-Key header (1-200 characters) with every new order')
    }
    const key = parse(S.idempotencyKey, rawKey, 'Idempotency-Key must be 1-200 characters')
    const order = parse(S.placeOrder, req.body)
    const { id, created } = await placeOrder(deps, req.actor, order, key)
    const view = await present(deps, await loadOrder(deps.pool, req.actor, id))
    if (created) res.status(201).location(`/api/orders/${id}`)
    else res.status(200).set('Idempotent-Replayed', 'true')
    res.json(view)
  })

  // The shared view (tracking.js): status, payment, the assigned rider's live point and ETA.
  router.get('/orders/:id', auth, async (req, res) => {
    res.json(await readOrder(deps, req.actor, idParam(req.params.id, 'Order')))
  })

  // Live tracking over Server-Sent Events (tracking.js). Ownership is checked BEFORE any SSE
  // header is sent, so a stranger gets an ordinary JSON 403, never an open stream.
  router.get('/orders/:id/track', auth, requireRole('customer', 'admin'), limit('stream'), async (req, res) => {
    const id = idParam(req.params.id, 'Order')
    await loadOrder(deps.pool, req.actor, id)
    openStream(deps, res, id, lastEventId(req.get('last-event-id')))
  })

  // Move an order through its lifecycle, e.g. {"status":"READY"}. transition() holds every
  // rule (who, from which status, with which guard); the handler only validates and responds.
  router.post('/orders/:id/status', auth, async (req, res) => {
    const id = idParam(req.params.id, 'Order')
    const { status } = parse(S.statusChange, req.body)
    res.json(await present(deps, await transition(deps, req.actor, id, status)))
  })

  // GPS ping, about every 5 s per rider. Redis only: no PostgreSQL row per ping, so 100 riders
  // (20 writes/s) or 1,000 riders (200 writes/s) never touch the order database.
  router.post('/riders/:id/location', auth, requireSelfRider, limit('ping'), async (req, res) => {
    const point = parse(S.point, req.body)
    const { at, onlineUntil } = await recordPing(deps, req.actor.id, point)
    res.json({
      rider_id: req.actor.id, lat: point.lat, lng: point.lng,
      received_at: new Date(at).toISOString(), online_until: new Date(onlineUntil).toISOString(),
    })
  })

  // The rider's open invitations. The worker creates them; riders poll this inbox.
  router.get('/riders/:id/offers', auth, requireSelfRider, async (req, res) => {
    res.json({ offers: await inbox(deps, req.actor.id) })
  })

  // Batching (bonus): the rider's whole plan, every stop of every order they carry, in the
  // order with the shortest ride. Only the rider sees it; customers get their own ETA.
  router.get('/riders/:id/route', auth, requireSelfRider, async (req, res) => {
    const { now, jobs } = await riderJobs(deps.pool, req.actor.id)
    let live
    try {
      live = await lastLocation(deps, req.actor.id)
    } catch (err) {
      log.warn('rider location unavailable', { riderId: req.actor.id, code: err.code ?? err.name })
    }
    res.json(routeView(req.actor.id, live, now, jobs))
  })

  // Accept one invitation. No body. The database clock decides whether the tap is in time.
  router.post('/riders/:id/offers/:offerId/accept', auth, requireSelfRider, async (req, res) => {
    const offerId = idParam(req.params.offerId, 'Offer')
    res.json(await present(deps, await accept(deps, req.actor.id, offerId)))
  })

  // Support assistant (support.js): "where is my order?" / "why is it late?", answered only
  // from tool results. The owning customer or an admin; the order ID comes from the body.
  router.post('/support/ask', auth, requireRole('customer', 'admin'), limit('support'), async (req, res) => {
    const { order_id: orderId, question } = parse(S.supportQuestion, req.body)
    res.json(await ask(deps, req.actor, { orderId, question }))
  })

  // Ops: delay evidence for one order, and every open order past its promised time.
  router.get('/ops/orders/:id/delay', auth, requireRole('admin'), async (req, res) => {
    res.json(await orderDelay(deps, req.actor, idParam(req.params.id, 'Order')))
  })
  router.get('/ops/delays', auth, requireRole('admin'), async (req, res) => {
    const { limit } = parse(S.opsLimit, req.query)
    res.json(await overdueOrders(deps, limit))
  })

  return router
}
