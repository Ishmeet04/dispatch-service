// Support assistant (workbook p. 24). Three separate parts, so no part can invent a fact:
//   1. intent()     a small Naive Bayes model decides WHAT is asked: "where" or "why"
//   2. tools        read-only functions fetch the facts: get_order, then classify_delay for "why"
//   3. templates    fixed sentences filled ONLY from the tool results
// The order ID comes from the validated request body, never from the question text, and the
// tools check access exactly like GET /api/orders/:id. No external AI service or key is used.
import { loadOrder } from './orders.js'
import { present, view, CLOSED } from './tracking.js'
import { HttpError } from './errors.js'
import { lastLocation } from './geo.js'
import { log } from './log.js'

// ---------------------------------------------------------------- 1. intent (Naive Bayes)

// Training phrases per intent. Words that say nothing about the intent are dropped first.
const EXAMPLES = {
  where: [
    'where is my order', 'where is my food', 'track my order', 'track my food', 'order status',
    'what is the status of my order', 'when will my order arrive', 'when will it arrive',
    'how long until delivery', 'how long will it take', 'how far away is the rider', 'where is the rider',
    'is my food on the way', 'has my order been picked up', 'when will i get my food', 'eta',
    'how much longer', 'is it coming', 'arrival time', 'delivery time', 'where is my delivery',
  ],
  why: [
    'why is it late', 'why is my order late', 'what caused the delay', 'why the delay',
    'why is it taking so long', 'why is my food delayed', 'what is the reason for the delay',
    'my order is late', 'order delayed', 'why so slow', 'what went wrong', 'why is there no rider',
    'why has nobody picked it up', 'reason for late delivery', 'it should have arrived already',
    'still not here why', 'running late', 'is my order delayed', 'why is it not here yet',
  ],
}
const STOPWORDS = new Set(['a', 'an', 'the', 'is', 'are', 'was', 'my', 'me', 'i', 'it', 'its', 'to', 'of',
  'for', 'be', 'been', 'has', 'have', 'will', 'please', 'can', 'you', 'there', 'this', 'that', 'so', 'do',
  'does', 'did', 'on', 'up', 'not', 'yet', 'get', 'any'])

// The workbook's tokenizer, minus the stop words.
export function tokens(text) {
  return (String(text).toLowerCase().match(/[a-z]+/g) ?? []).filter(word => !STOPWORDS.has(word))
}

// Training = counting: how often each word appears under each intent.
function train(examples) {
  const counts = {}
  const totals = {}
  const vocabulary = new Set()
  for (const [label, phrases] of Object.entries(examples)) {
    counts[label] = new Map()
    totals[label] = 0
    for (const word of phrases.flatMap(tokens)) {
      counts[label].set(word, (counts[label].get(word) ?? 0) + 1)
      totals[label]++
      vocabulary.add(word)
    }
  }
  return { counts, totals, vocabulary }
}
const MODEL = train(EXAMPLES)

// Equal priors, so each intent's score is the sum over the question's KNOWN words of
//   log((count(word, intent) + 1) / (words in intent + |vocabulary|))
// The +1 (Laplace smoothing) keeps a word never seen under an intent from scoring -infinity.
// Returns null when no known word remains: such a question is rejected, not guessed.
export function intent(question, model = MODEL) {
  const known = tokens(question).filter(word => model.vocabulary.has(word))
  if (!known.length) return null
  const scores = {}
  for (const label of Object.keys(model.counts)) {
    const denominator = model.totals[label] + model.vocabulary.size
    scores[label] = known.reduce((sum, word) => sum + Math.log(((model.counts[label].get(word) ?? 0) + 1) / denominator), 0)
  }
  return { label: scores.why > scores.where ? 'why' : 'where', scores, words: known }
}

// ---------------------------------------------------------------- 2. tools (read-only)

// get_order: an authenticated actor and an explicit order ID -> the shared order view.
// 404 when absent, 403 when the order belongs to someone else.
export async function getOrderTool(deps, actor, orderId) {
  const row = await loadOrder(deps.pool, actor, orderId)
  return { row, view: await present(deps, row) }
}

// classify_delay: inspects the SAME snapshot, plus how many offers expired unanswered.
export async function delayTool({ pool }, { row, view: current }) {
  const { rows: [{ expired }] } = await pool.query(
    "SELECT count(*)::int AS expired FROM offers WHERE order_id = $1 AND state = 'EXPIRED'", [row.id])
  return classifyDelay(current, { now: row.now, expiredOffers: expired })
}

const seconds = (from, to) => Math.max(0, Math.round((to - from) / 1000))

// Pure: the evidence, evaluated top to bottom (workbook p. 24). "overdue" needs an open order
// past its promised time; it is a fact about the clock, not a cause.
export function classifyDelay(order, { now, expiredOffers }) {
  const open = !CLOSED.has(order.status)
  const promised = Date.parse(order.promised_at)
  const overdue = open && now.getTime() > promised
  let category
  if (!open) category = 'CLOSED'
  else if (!order.paid) category = 'PAYMENT_PENDING'
  else if (order.status === 'PLACED') category = 'AWAITING_RESTAURANT'
  else if (order.status === 'ACCEPTED') category = 'PREPARATION'
  else if (order.status === 'READY' && !order.rider_id) category = expiredOffers > 0 ? 'OFFER_TIMEOUT' : 'AWAITING_RIDER'
  else if (order.rider_online === false) category = 'STALE_LOCATION'
  else if (order.status === 'READY') category = 'AWAITING_PICKUP'
  else category = 'IN_TRANSIT'
  return {
    category,
    overdue,
    evidence: {
      status: order.status,
      paid: order.paid,
      rider_assigned: Boolean(order.rider_id),
      rider_online: order.rider_online,
      expired_offers: expiredOffers,
      seconds_since_update: seconds(Date.parse(order.updated_at), now.getTime()),
      seconds_since_gps: order.rider_location ? seconds(Date.parse(order.rider_location.last_seen), now.getTime()) : null,
      promised_at: order.promised_at,
      seconds_past_promise: overdue ? seconds(promised, now.getTime()) : 0,
      eta_seconds: order.eta_seconds,
    },
  }
}

// ---------------------------------------------------------------- 3. templates

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const minutes = s => plural(Math.max(1, Math.round(s / 60)), 'minute')
const etaSentence = v => (v.eta_seconds === null ? '' : ` It should arrive in about ${minutes(v.eta_seconds)}.`)
const NO_GPS = 'the rider\'s location has not updated in the last minute, so I can\'t give a live ETA right now.'

function whereAnswer(v, now) {
  if (v.status === 'CANCELLED') return 'Your order was cancelled.'
  if (v.status === 'DELIVERED') {
    const ago = seconds(Date.parse(v.delivered_at), now)
    return `Your order was delivered ${ago < 60 ? 'just now' : minutes(ago) + ' ago'}.`
  }
  if (!v.paid) return 'We haven\'t received payment for this order yet. The restaurant gets it as soon as the payment succeeds.'
  if (v.status === 'PLACED') return 'Payment received. Your order is waiting for the restaurant to accept it.' + etaSentence(v)
  if (v.status === 'ACCEPTED') return 'The restaurant has accepted your order and is preparing it.' + etaSentence(v)
  if (!v.rider_id) return 'Your food is ready and we are assigning the nearest free rider.' + etaSentence(v)
  const lead = v.status === 'READY' ? 'A rider has accepted your order and is heading to the restaurant'
    : 'Your order is on the way'
  if (v.rider_online === false) return `${lead}, but ${NO_GPS}`
  if (v.rider_online === null) return `${lead}. I can't read the rider's live location right now.`
  return lead + '.' + etaSentence(v)
}

// Before promised_at the honest answer is "not late yet" plus where the order stands.
const ON_TIME = {
  AWAITING_RESTAURANT: 'Your order is waiting for the restaurant to accept it and is still within the estimate.',
  PREPARATION: 'Your order is being prepared and is still within the estimate.',
  AWAITING_RIDER: 'Your food is ready and we are assigning the nearest free rider. It is still within the estimate.',
  OFFER_TIMEOUT: 'Your food is ready and we are offering it to the next nearest rider. It is still within the estimate.',
  AWAITING_PICKUP: 'A rider is heading to the restaurant for your order. It is still within the estimate.',
  STALE_LOCATION: 'A rider has your order, but their location is out of date. It is still within the estimate.',
  IN_TRANSIT: 'Your order is on the way and still within the estimate.',
}
const CAUSE = {
  AWAITING_RESTAURANT: 'The restaurant has not accepted the order yet.',
  PREPARATION: 'The restaurant has not marked the food ready yet.',
  AWAITING_RIDER: 'No rider has accepted it yet. We are still looking for the nearest free rider.',
  AWAITING_PICKUP: 'A rider has accepted it and the pickup is still pending.',
  STALE_LOCATION: 'The rider\'s last location is out of date, so I can\'t confirm where they are.',
  IN_TRANSIT: 'Your rider is on the way, but the cause is unknown.',
}

function whyAnswer(v, delay) {
  const { category, overdue, evidence } = delay
  if (category === 'CLOSED') {
    return v.status === 'DELIVERED' ? 'Your order has already been delivered.' : 'Your order was cancelled, so it will not be delivered.'
  }
  if (category === 'PAYMENT_PENDING') return 'Your order has not started because we have not received payment yet.'
  if (!overdue) return ON_TIME[category]
  const cause = category === 'OFFER_TIMEOUT'
    ? `${plural(evidence.expired_offers, 'rider offer')} expired without being accepted. We are offering it to the next nearest rider.`
    : CAUSE[category]
  return `The promised time passed ${minutes(evidence.seconds_past_promise)} ago. ${cause}`
}

// ---------------------------------------------------------------- the endpoint

export async function ask(deps, actor, { orderId, question }) {
  const asked = intent(question)
  if (!asked) {
    throw new HttpError(422, 'question_not_understood',
      'Ask where your order is (for example "Where is my order?") or why it is late ("Why is it late?")')
  }
  const toolCalls = []
  const call = async (name, run) => {
    const result = await run()
    toolCalls.push(name) // recorded after it ran: the list shows calls actually executed
    log.info('support tool call', { tool: name, orderId, actor: actor.role })
    return result
  }
  const snapshot = await call('get_order', () => getOrderTool(deps, actor, orderId))
  const current = snapshot.view
  const now = snapshot.row.now.getTime()
  if (asked.label === 'where') {
    return {
      order_id: orderId, intent: 'where', status: current.status,
      answer: whereAnswer(current, now),
      eta_seconds: current.eta_seconds, eta: current.eta,
      tool_calls: toolCalls,
      evidence: {
        status: current.status, paid: current.paid, rider_assigned: Boolean(current.rider_id),
        rider_online: current.rider_online, eta_seconds: current.eta_seconds, promised_at: current.promised_at,
      },
    }
  }
  const delay = await call('classify_delay', () => delayTool(deps, snapshot))
  return {
    order_id: orderId, intent: 'why', status: current.status,
    answer: whyAnswer(current, delay),
    eta_seconds: current.eta_seconds, eta: current.eta,
    tool_calls: toolCalls,
    delay: { category: delay.category, overdue: delay.overdue },
    evidence: delay.evidence,
  }
}

// ---------------------------------------------------------------- ops

// GET /api/ops/orders/:id/delay: the same two tools, for an admin.
export async function orderDelay(deps, admin, orderId) {
  const snapshot = await getOrderTool(deps, admin, orderId)
  const delay = await delayTool(deps, snapshot)
  return {
    order_id: orderId, status: snapshot.view.status, tool_calls: ['get_order', 'classify_delay'],
    delay: { category: delay.category, overdue: delay.overdue }, evidence: delay.evidence,
  }
}

// GET /api/ops/delays: open orders past their promised time, oldest promise first, each with
// its category, plus a count per category, so ops can see WHERE lateness comes from.
const OVERDUE = `
SELECT o.*, f.rider_id, clock_timestamp() AS now,
  (SELECT count(*)::int FROM offers x WHERE x.order_id = o.id AND x.state = 'EXPIRED') AS expired_offers
FROM orders o
LEFT JOIN offers f ON f.order_id = o.id AND f.state IN ('ACCEPTED', 'FINISHED')
WHERE o.status NOT IN ('DELIVERED', 'CANCELLED') AND o.promised_at < clock_timestamp()
ORDER BY o.promised_at
LIMIT $1`

export async function overdueOrders(deps, limit) {
  const { rows } = await deps.pool.query(OVERDUE, [limit])
  const orders = []
  const byCategory = {}
  for (const row of rows) {
    let live = null
    if (row.rider_id) live = await lastLocation(deps, row.rider_id).catch(() => undefined)
    const delay = classifyDelay(view(row, live), { now: row.now, expiredOffers: row.expired_offers })
    byCategory[delay.category] = (byCategory[delay.category] ?? 0) + 1
    orders.push({ order_id: row.id, status: row.status, category: delay.category, evidence: delay.evidence })
  }
  return { overdue_orders: orders.length, by_category: byCategory, orders }
}

