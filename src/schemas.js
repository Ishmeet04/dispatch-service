// Input contracts. Every request body, header and path parameter passes through one of
// these before any business code runs. Unknown keys are dropped, never stored.
import { z } from 'zod'

export const MAX_PAISE = 999_999_999_999 // matches the orders.total_paise CHECK constraint

// IDs are lower-cased so 'ABC...' and 'abc...' can never become two different keys.
export const uuid = z.uuid().transform(s => s.toLowerCase())

// Redis GEO cannot index latitudes beyond +-85.05112878 (Web Mercator limit).
export const point = z.object({
  lat: z.number().min(-85.05112878).max(85.05112878),
  lng: z.number().min(-180).max(180),
})

// Rupees with at most two decimals, converted to INTEGER paise: 125.5 -> 12550.
// Checking the decimal text avoids float maths: 0.1 + 0.2 arrives as 0.30000000000000004
// and is rejected instead of being silently rounded.
export const money = z.number().positive().max(9_999_999_999.99)
  .refine(n => /^\d+(\.\d{1,2})?$/.test(String(n)), 'Use at most two decimal places')
  .transform(n => {
    const [whole, fraction = ''] = String(n).split('.')
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  })

const itemId = z.union([
  z.string().trim().min(1).max(64),
  z.number().int().nonnegative().transform(String),
])

const item = z.object({
  id: itemId.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  quantity: z.number().int().min(1).max(100).default(1),
  price: money.optional(), // unit price in rupees
}).refine(i => i.id !== undefined || i.name !== undefined, 'Each item needs a name or an id')

const lineTotal = items => items.reduce((sum, i) => sum + i.quantity * i.price, 0)

// POST /api/orders. Accepts a total alone, a fully priced basket, or both (they must agree).
export const placeOrder = z.object({
  restaurant_id: uuid,
  total: money.optional(),
  items: z.array(item).min(1).max(50).optional(),
  delivery_location: point.nullish(), // omitted -> the customer's registered location
}).superRefine((o, ctx) => {
  const items = o.items ?? []
  const priced = items.filter(i => i.price !== undefined)
  if (priced.length && priced.length !== items.length) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: 'Price every item or none of them' })
  } else if (o.total === undefined && (!items.length || priced.length !== items.length)) {
    ctx.addIssue({ code: 'custom', path: ['total'], message: 'Provide a total or a fully priced items list' })
  } else if (priced.length) {
    const sum = lineTotal(priced)
    if (!Number.isSafeInteger(sum) || sum > MAX_PAISE) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: 'Basket total is too large' })
    } else if (o.total !== undefined && o.total !== sum) {
      ctx.addIssue({ code: 'custom', path: ['total'], message: `total does not match the items (${sum / 100})` })
    }
  }
}).transform(o => ({
  restaurantId: o.restaurant_id,
  totalPaise: o.total ?? lineTotal(o.items),
  items: (o.items ?? []).map(i => ({
    id: i.id ?? null, name: i.name ?? null, quantity: i.quantity, price_paise: i.price ?? null,
  })),
  drop: o.delivery_location ?? null,
}))

export const idempotencyKey = z.string().trim().min(1).max(200)

// POST /api/orders/:id/status. Any real status passes validation (PLACED included); whether
// the move is LEGAL is decided by transition() against the current status, as a 409.
export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
export const statusChange = z.object({ status: z.enum(ORDER_STATUSES) })

// POST /api/payments/webhook, read only AFTER the signature is verified. An event ID is an
// opaque provider string, compared exactly (not trimmed or lower-cased).
const eventId = z.string().min(1).max(200).regex(/^\S+$/, 'must not contain whitespace')
export const webhookEnvelope = z.object({ id: eventId, type: z.string().min(1).max(100) })
export const paymentSucceeded = z.object({
  id: eventId,
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: uuid, amount: money }), // amount in rupees, like the order total
}).transform(e => ({ id: e.id, orderId: e.data.order_id, amountPaise: e.data.amount }))

// POST /api/support/ask. The order ID is a separate, validated field: the assistant never
// takes an ID from the question text.
export const supportQuestion = z.object({
  order_id: uuid,
  question: z.string().trim().min(1).max(500),
})

// GET /api/ops/delays?limit=50
export const opsLimit = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) })

// POST /api/eval/actors. Bounds are choices for this exercise.
const count = z.number().int().min(0).max(500).default(0)
export const fixture = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: point.default({ lat: 30.7333, lng: 76.7794 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
})
