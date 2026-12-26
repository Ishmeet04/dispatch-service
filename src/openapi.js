// OpenAPI 3.0 description of what Express actually serves. /docs renders it with Swagger UI.
// Keep it in step with routes.js: every implemented route is documented here.
const json = schema => ({ 'application/json': { schema } })
const ref = name => ({ $ref: `#/components/schemas/${name}` })
const problem = description => ({ description, content: json(ref('Error')) })

const ERRORS = {
  400: problem('Malformed request: invalid JSON or a missing required header'),
  401: problem('Bearer token missing, invalid or expired'),
  403: problem('Authenticated, but this account may not do this'),
  404: problem('No such resource'),
  409: problem('Conflicts with the current state'),
  422: problem('Input failed validation (see error.details)'),
  429: {
    description: 'Rate limited: this actor (or source address) used up its token bucket. Retry after Retry-After seconds.',
    headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds until a token is available' } },
    content: json(ref('Error')),
  },
}
const errors = (...codes) => Object.fromEntries(codes.map(code => [code, ERRORS[code]]))

const uuid = { type: 'string', format: 'uuid' }
const time = { type: 'string', format: 'date-time' }
const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']

const schemas = {
  Error: {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: { type: 'string', example: 'validation_error' },
          message: { type: 'string', example: 'Invalid input' },
          details: {
            type: 'array',
            description: 'Present for validation errors: one entry per invalid field',
            items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } } },
          },
        },
      },
    },
  },
  Point: {
    type: 'object',
    required: ['lat', 'lng'],
    properties: {
      lat: { type: 'number', minimum: -85.05112878, maximum: 85.05112878, example: 30.777 },
      lng: { type: 'number', minimum: -180, maximum: 180, example: 76.79 },
    },
  },
  OrderItem: {
    type: 'object',
    description: 'Needs a name or an id.',
    properties: {
      id: { type: 'string' },
      name: { type: 'string', example: 'Paneer roll' },
      quantity: { type: 'integer', minimum: 1, maximum: 100, default: 1, example: 2 },
      price: { type: 'number', description: 'Unit price in rupees, at most 2 decimals', example: 125 },
    },
  },
  PlaceOrder: {
    type: 'object',
    required: ['restaurant_id'],
    description: 'Send a total, a fully priced items list, or both (then they must agree). ' +
      'Without delivery_location the customer\'s registered location is used.',
    properties: {
      restaurant_id: uuid,
      total: { type: 'number', description: 'Rupees, at most 2 decimals', example: 250 },
      items: { type: 'array', minItems: 1, maxItems: 50, items: ref('OrderItem') },
      delivery_location: ref('Point'),
    },
  },
  Order: {
    type: 'object',
    required: ['id', 'status', 'total'],
    properties: {
      id: uuid,
      status: { type: 'string', enum: STATUSES },
      total: { type: 'number', description: 'Rupees', example: 250 },
      currency: { type: 'string', example: 'INR' },
      paid: { type: 'boolean' },
      rider_id: { ...uuid, nullable: true, description: 'Set once a rider accepts' },
      customer_id: uuid,
      restaurant_id: uuid,
      items: { type: 'array', items: ref('OrderItem') },
      pickup: ref('Point'),
      delivery_location: ref('Point'),
      created_at: time,
      updated_at: { ...time, description: 'When the current status began' },
      paid_at: { ...time, nullable: true },
      promised_at: { ...time, description: 'Fixed at placement: created_at + 1200 s + 180 s per km. "Late" means after this.' },
      rider_location: {
        ...ref('RiderLocation'),
        nullable: true,
        description: 'The assigned rider\'s latest point while the order is open. null before assignment, ' +
          'after 60 s without a ping, and once the order is delivered or cancelled.',
      },
      rider_online: {
        type: 'boolean', nullable: true,
        description: 'false when the assigned rider has not pinged for 60 s (the assignment stays). ' +
          'null when no rider is assigned or the order is closed.',
      },
      eta_seconds: {
        type: 'integer', nullable: true, example: 106,
        description: 'Seconds until delivery: 180 s per km at 20 km/h plus 45 s per stop, plus kitchen and ' +
          'dispatch allowances before a rider is assigned. When the rider carries two orders, it follows ' +
          'their planned route, so stops before yours count. 0 once delivered. null when unpaid, cancelled, ' +
          'or the assigned rider is silent.',
      },
      eta: { ...time, nullable: true, description: 'now + eta_seconds (UTC); the delivery time once delivered' },
      delivered_at: { ...time, nullable: true },
    },
  },
  RiderLocation: {
    type: 'object',
    properties: {
      lat: { type: 'number', example: 30.647 },
      lng: { type: 'number', example: 76.73 },
      online: { type: 'boolean', example: true },
      last_seen: { ...time, description: 'Server time of the ping this point came from' },
    },
  },
  ActorFixture: {
    type: 'object',
    properties: {
      riders: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
      restaurants: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
      customers: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
      near: ref('Point'),
      rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
    },
  },
  ActorFixtureResult: {
    type: 'object',
    properties: {
      riders: {
        type: 'array',
        items: { type: 'object', properties: { id: uuid, token: { type: 'string' }, capacity: { type: 'integer' } } },
      },
      restaurants: {
        type: 'array',
        items: { type: 'object', properties: { id: uuid, token: { type: 'string' } } },
      },
      customers: {
        type: 'array',
        items: { type: 'object', properties: { id: uuid, token: { type: 'string' } } },
      },
    },
  },
  StatusChange: {
    type: 'object',
    required: ['status'],
    properties: { status: { type: 'string', enum: STATUSES, example: 'READY' } },
  },
  LocationReceipt: {
    type: 'object',
    properties: {
      rider_id: uuid,
      lat: { type: 'number', example: 30.766 },
      lng: { type: 'number', example: 76.782 },
      received_at: { ...time, description: 'Server receipt time (the phone clock is not used)' },
      online_until: { ...time, description: 'The rider counts as offline after this without another ping' },
    },
  },
  PaymentEvent: {
    type: 'object',
    required: ['id', 'type', 'data'],
    properties: {
      id: { type: 'string', description: 'Provider event ID. Each one is processed at most once.', example: 'evt_42' },
      type: {
        type: 'string', example: 'payment.succeeded',
        description: 'Only payment.succeeded changes data; other signed types are acknowledged and ignored.',
      },
      data: {
        type: 'object',
        required: ['order_id', 'amount'],
        properties: {
          order_id: uuid,
          amount: { type: 'number', description: 'Rupees, at most 2 decimals; must equal the order total', example: 250 },
        },
      },
    },
  },
  Offer: {
    type: 'object',
    required: ['offer_id', 'order_id'],
    properties: {
      offer_id: uuid,
      order_id: uuid,
      expires_at: { ...time, description: 'Accept before this; 30 seconds after the offer was made' },
      seconds_left: { type: 'integer', description: 'From the database clock, so a wrong phone clock does not matter', example: 27 },
      pickup: ref('Point'),
      distance_km: { type: 'number', nullable: true, example: 1.24,
        description: 'Straight-line distance from the rider to the pickup when the offer was made' },
      surge: { type: 'boolean', example: false,
        description: 'True when the search radius was widened from 5 to 10 km because 10 or more orders were waiting' },
    },
  },
  RouteStop: {
    type: 'object',
    required: ['seq', 'kind', 'order_id', 'lat', 'lng'],
    properties: {
      seq: { type: 'integer', example: 1 },
      kind: { type: 'string', enum: ['pickup', 'drop'] },
      order_id: uuid,
      lat: { type: 'number', example: 30.647 },
      lng: { type: 'number', example: 76.73 },
      km_from_previous: { type: 'number', nullable: true, example: 0.84,
        description: 'From the previous stop, or from the rider for the first one (null while the rider is silent)' },
      eta_seconds: { type: 'integer', nullable: true, example: 196, description: 'Riding plus 45 s at every stop up to this one' },
      eta: { ...time, nullable: true },
    },
  },
  RiderRoute: {
    type: 'object',
    required: ['rider_id', 'orders', 'stops'],
    properties: {
      rider_id: uuid,
      rider_location: { type: 'object', nullable: true, properties: {
        lat: { type: 'number' }, lng: { type: 'number' }, last_seen: time } },
      rider_online: { type: 'boolean', nullable: true, description: 'null when Redis could not be read' },
      orders: { type: 'integer', description: 'Accepted orders still being carried', example: 2 },
      total_km: { type: 'number', example: 3.42 },
      eta_seconds: { type: 'integer', nullable: true, description: 'Until the last stop' },
      stops: { type: 'array', items: ref('RouteStop'),
        description: 'Shortest order of stops: every pickup before its drop-off. Exact search for up to ' +
          '2 orders (6 legal sequences), nearest feasible stop for more.' },
    },
  },
  OfferList: {
    type: 'object',
    required: ['offers'],
    properties: { offers: { type: 'array', items: ref('Offer') } },
  },
  SupportQuestion: {
    type: 'object',
    required: ['order_id', 'question'],
    properties: {
      order_id: { ...uuid, description: 'The order to answer about. An ID written inside the question is ignored.' },
      question: { type: 'string', minLength: 1, maxLength: 500, example: 'Why is it late?' },
    },
  },
  DelayEvidence: {
    type: 'object',
    description: 'The facts classify_delay used, all read from the database and the rider\'s live key.',
    properties: {
      status: { type: 'string', enum: STATUSES },
      paid: { type: 'boolean' },
      rider_assigned: { type: 'boolean' },
      rider_online: { type: 'boolean', nullable: true },
      expired_offers: { type: 'integer', description: 'Offers that ran out unanswered' },
      seconds_since_update: { type: 'integer', description: 'Since the current status began' },
      seconds_since_gps: { type: 'integer', nullable: true },
      promised_at: time,
      seconds_past_promise: { type: 'integer', description: '0 unless overdue' },
      eta_seconds: { type: 'integer', nullable: true },
    },
  },
  Delay: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: ['CLOSED', 'PAYMENT_PENDING', 'AWAITING_RESTAURANT', 'PREPARATION', 'OFFER_TIMEOUT',
          'AWAITING_RIDER', 'STALE_LOCATION', 'AWAITING_PICKUP', 'IN_TRANSIT'],
        description: 'The first matching rule, top to bottom: closed or unpaid; restaurant has not accepted; ' +
          'kitchen; READY with no rider (OFFER_TIMEOUT if offers expired); rider GPS stale; rider heading to ' +
          'pickup; on the way. IN_TRANSIT means no specific cause is confirmed.',
      },
      overdue: { type: 'boolean', description: 'Open and past promised_at' },
    },
  },
  SupportAnswer: {
    type: 'object',
    required: ['status', 'answer', 'tool_calls'],
    properties: {
      order_id: uuid,
      intent: { type: 'string', enum: ['where', 'why'] },
      status: { type: 'string', enum: STATUSES, description: 'Copied from get_order, never generated' },
      answer: { type: 'string', example: 'Your order is on the way and still within the estimate.' },
      eta_seconds: { type: 'integer', nullable: true, example: 106 },
      eta: { ...time, nullable: true },
      tool_calls: { type: 'array', items: { type: 'string', enum: ['get_order', 'classify_delay'] }, example: ['get_order', 'classify_delay'] },
      delay: { ...ref('Delay'), description: 'Only for a "why" question' },
      evidence: { type: 'object', description: 'The tool results the answer was written from (DelayEvidence for "why")' },
    },
  },
  OrderDelay: {
    type: 'object',
    properties: {
      order_id: uuid,
      status: { type: 'string', enum: STATUSES },
      tool_calls: { type: 'array', items: { type: 'string' } },
      delay: ref('Delay'),
      evidence: ref('DelayEvidence'),
    },
  },
  DelayReport: {
    type: 'object',
    properties: {
      overdue_orders: { type: 'integer' },
      by_category: { type: 'object', additionalProperties: { type: 'integer' }, example: { AWAITING_RIDER: 3, PREPARATION: 1 } },
      orders: {
        type: 'array',
        items: { type: 'object', properties: {
          order_id: uuid, status: { type: 'string', enum: STATUSES },
          category: { type: 'string' }, evidence: ref('DelayEvidence') } },
      },
    },
  },
  WebhookReceipt: {
    type: 'object',
    properties: {
      received: { type: 'boolean', example: true },
      handled: { type: 'boolean', description: 'false for an event type this service ignores' },
      event_id: { type: 'string', example: 'evt_42' },
      order_id: uuid,
      paid_at: time,
    },
  },
}

const parameters = {
  OrderId: { in: 'path', name: 'id', required: true, schema: uuid },
  RiderId: { in: 'path', name: 'id', required: true, description: 'Must be the rider in the token', schema: uuid },
  OfferId: { in: 'path', name: 'offerId', required: true, schema: uuid },
  IdempotencyKey: {
    in: 'header',
    name: 'Idempotency-Key',
    required: true,
    description: 'Client-generated, 1-200 characters. Reuse it to retry the SAME purchase; ' +
      'use a new one for a new purchase.',
    schema: { type: 'string', minLength: 1, maxLength: 200 },
    example: 'checkout-42',
  },
}

export function buildSpec() {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live',
      version: '0.4.0',
      description: 'Order dispatch and live tracking backend.\n\n' +
        '**Try it:** call `POST /api/eval/actors`, copy a token from the response, press ' +
        '**Authorize** and paste it. Every error has the shape ' +
        '`{"error":{"code","message"}}`.',
    },
    tags: [
      { name: 'System', description: 'Liveness, readiness and documentation' },
      { name: 'Evaluation', description: 'Test fixture, only when ENABLE_EVAL=true' },
      { name: 'Orders', description: 'Placement, lifecycle and reads' },
      { name: 'Payments', description: 'Signed webhook from the mock payment provider' },
      { name: 'Riders', description: 'Location pings, the offers inbox and accepting an offer' },
    ],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas,
      parameters,
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Liveness: the process is running',
          security: [],
          responses: { 200: { description: 'Alive', content: json({ type: 'object', properties: { status: { type: 'string', example: 'ok' } } }) } },
        },
      },
      '/ready': {
        get: {
          tags: ['System'],
          summary: 'Readiness: PostgreSQL, Redis and a dispatch worker are up',
          description: 'Each check is ok, down, timeout or (worker only) missing: no worker heartbeat ' +
            'in the last 15 seconds. `dispatch` counts tasks that were due more than 5 seconds ago ' +
            'and have not been handled; a healthy worker keeps it at zero. Point a host\'s restart ' +
            'health check at /health instead: a stopped worker is no reason to restart the API.',
          security: [],
          responses: {
            200: {
              description: 'All checks ok',
              content: json({
                type: 'object',
                properties: {
                  status: { type: 'string', example: 'ready' },
                  checks: { type: 'object', example: { database: 'ok', redis: 'ok', worker: 'ok' } },
                  dispatch: { type: 'object', nullable: true, example: { overdue_tasks: 0, oldest_overdue_seconds: 0 } },
                },
              }),
            },
            503: { description: 'At least one check failed; status is "unavailable" and checks says which' },
          },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Evaluation'],
          summary: 'Create synthetic riders, restaurants and customers with tokens',
          description: 'Public on purpose for automated evaluation; the route only exists when ' +
            'ENABLE_EVAL=true. It never creates admins. Riders become dispatchable after their ' +
            'first location ping.',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: ref('ActorFixture'),
                example: { riders: 2, restaurants: 1, customers: 2, near: { lat: 30.765, lng: 76.782 }, rider_capacity: 2 },
              },
            },
          },
          responses: { 200: { description: 'Created actors and their bearer tokens', content: json(ref('ActorFixtureResult')) }, ...errors(400, 422, 429) },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Report the rider\'s location (every ~5 s)',
          description: 'Only the rider in the token may report for this ID. Stored in Redis only: ' +
            'a GEO index for nearest-rider search plus a presence key that expires 60 s after the ' +
            'last ping, after which the rider is offline for dispatch. Latitude is limited to ' +
            '±85.05112878, the range Redis GEO can index.',
          parameters: [{ $ref: '#/components/parameters/RiderId' }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref('Point'), example: { lat: 30.766, lng: 76.782 } } },
          },
          responses: {
            200: { description: 'Location stored', content: json(ref('LocationReceipt')) },
            ...errors(401, 403, 422, 429),
            503: { description: 'Location store unavailable: retry (Retry-After: 1)', content: json(ref('Error')) },
          },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'The rider\'s open offers',
          description: 'Only the rider in the token. Lists OPEN offers that are still inside their ' +
            '30-second window, soonest deadline first; an empty list when there are none. The worker ' +
            'creates offers when an order becomes READY: nearest online rider with a free slot first, ' +
            'within 5 km, or 10 km while 10 or more orders are waiting for a rider (surge).',
          parameters: [{ $ref: '#/components/parameters/RiderId' }],
          responses: { 200: { description: 'Open offers', content: json(ref('OfferList')) }, ...errors(401, 403) },
        },
      },
      '/api/riders/{id}/route': {
        get: {
          tags: ['Riders'],
          summary: 'The rider\'s planned route (batching)',
          description: 'Only the rider in the token. Every stop of every accepted order still being ' +
            'carried (READY: pickup then drop-off; PICKED_UP: drop-off), in the order with the shortest ' +
            'ride. Customers never see this plan: their own ETA counts the stops before theirs.',
          parameters: [{ $ref: '#/components/parameters/RiderId' }],
          responses: { 200: { description: 'The plan', content: json(ref('RiderRoute')) }, ...errors(401, 403) },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Accept an offer (no body)',
          description: 'Only the invited rider, only while the offer is open, only within 30 seconds ' +
            'by the database clock, and only while the rider is online (a ping in the last 60 s). ' +
            'Exactly one tap wins; the order stays READY with `rider_id` set until the rider ' +
            'collects the food (PICKED_UP). 409 codes: `offer_expired` (too late, even if the ' +
            'worker has not closed it yet), `offer_closed` (already accepted, cancelled or ' +
            'delivered), `rider_offline`. Another rider\'s offer answers 404, like a missing one.',
          parameters: [{ $ref: '#/components/parameters/RiderId' }, { $ref: '#/components/parameters/OfferId' }],
          responses: {
            200: { description: 'Accepted: the order with rider_id', content: json(ref('Order')) },
            ...errors(401, 403, 404, 409),
          },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Payment webhook from the mock provider (signed, no JWT)',
          description: 'Authenticated by `X-Signature: t=<unix seconds>,v1=<hex>`, where ' +
            '`v1 = HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw body>")` over the exact bytes sent. ' +
            'A timestamp more than 300 s from server time is refused. Each event ID is processed ' +
            'once and the amount must equal the order total. The order stays PLACED with ' +
            '`paid: true`, ready for the restaurant to accept. Swagger UI cannot compute the ' +
            'signature: send one with `npm run pay -- <order-id> <amount>`.',
          security: [],
          parameters: [{
            in: 'header', name: 'X-Signature', required: true, schema: { type: 'string' },
            example: 't=1766563200,v1=9f2c…64 hex digits',
          }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: ref('PaymentEvent'),
                example: { id: 'evt_42', type: 'payment.succeeded', data: { order_id: '00000000-0000-4000-8000-000000000000', amount: 250 } },
              },
            },
          },
          responses: {
            200: { description: 'Payment recorded (or an ignored event type acknowledged)', content: json(ref('WebhookReceipt')) },
            400: problem('Signed body is not valid JSON'),
            401: problem('Signature missing, malformed, wrong, or outside the 300-second window'),
            404: problem('No such order'),
            409: problem('Event already processed (replay), order already paid or closed, or amount does not match the total'),
            413: problem('Body larger than 64kb'),
            415: problem('Compressed bodies are not accepted'),
            422: problem('Signed event is missing an ID, order ID or valid amount (see error.details)'),
          },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Place an order (customer)',
          description: 'Idempotent per (customer, Idempotency-Key). The same key with the same ' +
            'request returns the original order with 200; with a different request, 409.',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: ref('PlaceOrder'),
                example: {
                  restaurant_id: '00000000-0000-4000-8000-000000000000',
                  total: 250,
                  items: [{ name: 'Paneer roll', quantity: 2, price: 125 }],
                  delivery_location: { lat: 30.777, lng: 76.79 },
                },
              },
            },
          },
          responses: {
            201: { description: 'Order created', content: json(ref('Order')) },
            200: {
              description: 'Retry of an earlier request with the same key: the original order',
              headers: { 'Idempotent-Replayed': { schema: { type: 'string', example: 'true' } } },
              content: json(ref('Order')),
            },
            ...errors(400, 401, 403, 409, 422),
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Read an order, with the rider\'s live point and ETA',
          description: 'Allowed for the owning customer, the owning restaurant, the assigned rider and admins. ' +
            'The same view is sent by the tracking stream and used by the support assistant.',
          parameters: [{ $ref: '#/components/parameters/OrderId' }],
          responses: { 200: { description: 'The order', content: json(ref('Order')) }, ...errors(401, 403, 404) },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Orders'],
          summary: 'Live tracking stream (Server-Sent Events)',
          description: [
            'Owning customer or admin. Ownership is checked before the stream starts, so a stranger gets a JSON 403.',
            'Frames (each `data:` is JSON):',
            '- `snapshot`: the whole order view (same as GET /api/orders/{id}). First frame, after a replay, and when the order changes without a status change (payment, rider assigned).',
            '- `status`: a status change, `id:` = its event number. The newest carries the full view; replayed older ones carry `historical: true` and no GPS.',
            '- `location`: the assigned rider moved, went silent (rider_online false, no ETA) or came back. No `id:`.',
            'The stream ends after DELIVERED (eta_seconds 0, rider_location null) or CANCELLED. An already closed order gets one snapshot.',
            'Reconnect with `Last-Event-ID: <last id>` to replay missed status changes. An idle stream gets a `: keep-alive` comment every 15 s.',
            'Browser EventSource cannot send a bearer token: use fetch streaming, or `curl -N -H "Authorization: Bearer $TOKEN" .../track`.',
          ].join('\n\n'),
          parameters: [
            { $ref: '#/components/parameters/OrderId' },
            { in: 'header', name: 'Last-Event-ID', required: false, schema: { type: 'string', pattern: '^[0-9]+$' },
              description: 'The last `id:` received; missed status changes are replayed first' },
          ],
          responses: {
            200: {
              description: 'An event stream that stays open until the order closes',
              content: { 'text/event-stream': { schema: { type: 'string' }, example:
                'id: 41\nevent: snapshot\ndata: {"id":"...","status":"PICKED_UP","eta_seconds":246,...}\n\n' +
                'event: location\ndata: {"id":"...","status":"PICKED_UP","eta_seconds":106,"rider_location":{"lat":30.647,"lng":76.73,"online":true,"last_seen":"..."},...}\n\n' +
                'id: 42\nevent: status\ndata: {"id":"...","status":"DELIVERED","eta_seconds":0,"rider_location":null,...}\n\n' } },
            },
            ...errors(401, 403, 404, 429),
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['Support'],
          summary: 'Ask "where is my order?" or "why is it late?"',
          description: 'Owning customer or admin. A local Naive Bayes model picks the intent; read-only tools fetch ' +
            'the facts (get_order for both, classify_delay for "why"); fixed templates write the answer. ' +
            'The status always comes from get_order. Questions with no recognised word get 422.',
          requestBody: { required: true, content: json(ref('SupportQuestion')) },
          responses: {
            200: { description: 'The grounded answer', content: json(ref('SupportAnswer')) },
            ...errors(401, 403, 404, 422, 429),
          },
        },
      },
      '/api/ops/orders/{id}/delay': {
        get: {
          tags: ['Ops'],
          summary: 'Delay category and evidence for one order (admin)',
          parameters: [{ $ref: '#/components/parameters/OrderId' }],
          responses: { 200: { description: 'Classification', content: json(ref('OrderDelay')) }, ...errors(401, 403, 404) },
        },
      },
      '/api/ops/delays': {
        get: {
          tags: ['Ops'],
          summary: 'Open orders past their promised time, classified (admin)',
          parameters: [{ in: 'query', name: 'limit', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }],
          responses: { 200: { description: 'Oldest promise first, with a count per category', content: json(ref('DelayReport')) }, ...errors(401, 403, 422) },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Move an order to its next status, or cancel it',
          description: 'Only these moves exist:\n\n' +
            '| From | To | Who | Guard or effect |\n| --- | --- | --- | --- |\n' +
            '| PLACED | ACCEPTED | owning restaurant | a payment is recorded |\n' +
            '| ACCEPTED | READY | owning restaurant | queues rider dispatch (outbox row) |\n' +
            '| READY | PICKED_UP | assigned rider | a rider has accepted the offer |\n' +
            '| PICKED_UP | DELIVERED | assigned rider | frees the rider\'s slot |\n' +
            '| PLACED, ACCEPTED | CANCELLED | customer or restaurant | |\n' +
            '| READY | CANCELLED | restaurant | closes any live offer |\n\n' +
            'Admins may make the same moves with the same guards. DELIVERED and CANCELLED are ' +
            'final. 409 codes: `illegal_transition` (not possible from the current status, ' +
            'including a repeat), `payment_required`, `rider_not_assigned`.',
          parameters: [{ $ref: '#/components/parameters/OrderId' }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref('StatusChange'), example: { status: 'ACCEPTED' } } },
          },
          responses: {
            200: { description: 'The order after the change', content: json(ref('Order')) },
            ...errors(401, 403, 404, 409, 422),
          },
        },
      },
    },
  }
}
