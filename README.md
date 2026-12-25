# Tomato Live

Order dispatch and live-tracking backend for a food-delivery city. A paid order that is
ready gets offered to the nearest free rider within seconds; no order can go to two riders,
no rider can carry more than their capacity, and the customer watches the rider move with
an updating ETA.

**Stack:** Node.js 24 · Express 5 · PostgreSQL 17 · Redis (GEO, Pub/Sub) · BullMQ 5 · Zod 4 · JWT

> **Status: Day 3 of 5.** Authentication, idempotent orders, the signed payment webhook, the
> order state machine, rider locations and dispatch are done: a worker process offers each READY
> order to the nearest free rider, with 30-second offers and race-safe acceptance. Next: live
> tracking over SSE with an ETA, and the AI support assistant. See [Feature status](#feature-status)
> and [ARCHITECTURE.md](ARCHITECTURE.md).

## Feature status

| Requirement | Status | Code |
| --- | --- | --- |
| M1 Auth and roles, input validation, one error format | ✅ Day 1 | `src/auth.js`, `src/schemas.js`, `src/errors.js` |
| M2 Order state machine, idempotent creation | ✅ Day 1 (creation) · Day 2 (transitions, cancellation) | `src/orders.js` |
| M3 Rider locations in Redis GEO, offline after 60 s | ✅ Day 2 (pings, presence, nearest-rider search) | `src/geo.js` |
| M4 Dispatch: nearest rider, 30 s offers, capacity-safe | ✅ Day 3 | `src/dispatch.js`, `src/relay.js`, `src/jobs.js`, `src/worker.js` |
| M5 Live tracking over SSE with ETA | ⏳ Day 4 | `src/tracking.js` |
| M6 Signed, idempotent payment webhook | ✅ Day 2 | `src/payments.js` |
| M7 AI support from real order data | ⏳ Day 4 | `src/support.js` |
| G1 Integration tests for dispatch races | ✅ Day 3 | `tests/dispatch.test.js`, `tests/worker.test.js`, `tests/races.test.js` |
| G2 Simulator: 200 orders, 100 moving riders | ✅ the kit's script passes against this code ([results](#measured-results)) | `scripts/simulate.mjs` |
| Bonus: batching, surge radius, rate limiting | ⏳ Day 5 | |

## Quick start

Requirements: Node.js 24 (`nvm use`), PostgreSQL 17 and Redis, either from Docker or installed locally.

```sh
npm ci
cp -n .env.example .env
openssl rand -hex 32        # paste the value after JWT_SECRET= in .env
```

Start the data services. Both options expose PostgreSQL on `127.0.0.1:55432` and Redis on `127.0.0.1:56379`.

```sh
docker compose up -d --wait     # option A: Docker
npm run services -- start       # option B: no Docker (local PostgreSQL 17 + redis-server)
```

Create the schema, start the two processes and verify:

```sh
npm run migrate                 # applies migrations/*.sql once each
npm start                       # terminal 1: the API, http://127.0.0.1:8000/docs
npm run worker                  # terminal 2: outbox relay + dispatch worker
npm test                        # unit + integration tests (needs the services, not the API)
npm run check -- 6              # workbook HTTP checks 1..6 against the running API and worker
npm run deadlines               # 62 s: a late tap is refused, the offer moves on, a silent rider is skipped
```

Stop the services with `docker compose stop` or `npm run services -- stop`. Data persists.

## Test logins

There are no passwords. Every request carries a bearer JWT (HS256, 24 h).

- **Customers, restaurants, riders:** call the evaluation fixture (enabled when `ENABLE_EVAL=true`):

  ```sh
  curl -s -X POST http://127.0.0.1:8000/api/eval/actors -H 'Content-Type: application/json' \
    -d '{"riders":2,"restaurants":1,"customers":2,"near":{"lat":30.765,"lng":76.782},"rider_capacity":2}'
  ```

  The response contains an `id` and a `token` for every actor.
- **Admin:** admins are never created over HTTP. Run the trusted local command
  `npm run admin-token -- 1h` to print a short-lived admin token.
- **Swagger UI:** open `/docs`, press **Authorize** and paste a token.
- **Mock payment provider:** `npm run pay -- <order-id> <amount>` sends a webhook signed with
  `WEBHOOK_SECRET` and prints a `curl` that replays the same bytes (expect 409).

### Walk one order through by hand

With the API running and the IDs and tokens from the fixture in shell variables
(`B=http://127.0.0.1:8000`):

```sh
curl -s -X POST $B/api/orders -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Idempotency-Key: $(uuidgen)" \
  -d "{\"restaurant_id\":\"$SHOP\",\"total\":250}"                       # 201 PLACED: set ORDER to its id
curl -s -X POST $B/api/orders/$ORDER/status -H "Authorization: Bearer $SHOP_TOKEN" \
  -d '{"status":"ACCEPTED"}'                                         # 409 payment_required
npm run pay -- $ORDER 250                                            # 200, paid, still PLACED
curl -s -X POST $B/api/orders/$ORDER/status -H "Authorization: Bearer $SHOP_TOKEN" -d '{"status":"ACCEPTED"}'
curl -s -X POST $B/api/riders/$RIDER/location -H "Authorization: Bearer $RIDER_TOKEN" \
  -d '{"lat":30.766,"lng":76.782}'                                   # the rider is online for 60 s
curl -s -X POST $B/api/orders/$ORDER/status -H "Authorization: Bearer $SHOP_TOKEN" -d '{"status":"READY"}'
curl -s $B/api/riders/$RIDER/offers -H "Authorization: Bearer $RIDER_TOKEN"   # set OFFER to offer_id
curl -s -X POST $B/api/riders/$RIDER/offers/$OFFER/accept -H "Authorization: Bearer $RIDER_TOKEN"
                                                                     # 200: rider_id set, still READY
curl -s -X POST $B/api/orders/$ORDER/status -H "Authorization: Bearer $RIDER_TOKEN" -d '{"status":"PICKED_UP"}'
curl -s -X POST $B/api/orders/$ORDER/status -H "Authorization: Bearer $RIDER_TOKEN" -d '{"status":"DELIVERED"}'
```

The worker must be running for the offer to appear (within about a second of READY).

Bodies are read as JSON even without a `Content-Type` header.

## API (implemented so far)

| Method and path | Who | Success | Errors |
| --- | --- | --- | --- |
| `GET /health` | public | 200 `{"status":"ok"}` | |
| `GET /ready` | public | 200 when PostgreSQL and Redis answer and a worker heartbeat is fresh; also counts overdue dispatch tasks | 503 |
| `GET /docs`, `GET /openapi.json` | public | Swagger UI and the OpenAPI 3 spec | |
| `POST /api/eval/actors` | public, only if `ENABLE_EVAL=true` | 200 actors with tokens | 422 |
| `POST /api/orders` + `Idempotency-Key` | customer | 201 new order · 200 retry of the same request | 400 no key · 401 · 403 · 409 key reused for a different order · 422 |
| `GET /api/orders/{id}` | owning customer or restaurant, assigned rider, admin | 200 | 401 · 403 · 404 |
| `POST /api/orders/{id}/status` | depends on the move (table below) | 200 updated order | 401 · 403 · 404 · 409 illegal move or failed guard · 422 |
| `POST /api/payments/webhook` + `X-Signature` | the payment provider (signature, no JWT) | 200 recorded | 400 · 401 forged or stale · 404 · 409 replay, already paid or wrong amount · 413 · 415 · 422 |
| `POST /api/riders/{id}/location` | that rider | 200 stored, online for 60 s | 401 · 403 · 422 · 503 retry |
| `GET /api/riders/{id}/offers` | that rider | 200 `{"offers":[{"offer_id","order_id","expires_at","seconds_left","pickup"}]}` | 401 · 403 |
| `POST /api/riders/{id}/offers/{offerId}/accept` | that rider | 200 the order with `rider_id`, still READY | 401 · 403 · 404 not this rider's offer · 409 `offer_expired`, `offer_closed`, `rider_offline` |

**Order lifecycle** (`POST /api/orders/{id}/status`, body `{"status":"READY"}`)

| From | To | Who | Guard or effect |
| --- | --- | --- | --- |
| PLACED | ACCEPTED | owning restaurant | a payment is recorded, else 409 `payment_required` |
| ACCEPTED | READY | owning restaurant | writes the dispatch task in the same transaction |
| READY | PICKED_UP | assigned rider | a rider accepted an offer, else 409 `rider_not_assigned` |
| PICKED_UP | DELIVERED | assigned rider | finishes the offer, freeing the rider's slot |
| PLACED or ACCEPTED | CANCELLED | customer or restaurant | removes pending work |
| READY | CANCELLED | restaurant | removes the task and closes any live offer |

Admins can make the same moves and pass the same guards. DELIVERED and CANCELLED are final.
Any other move, including repeating the current status, is 409 `illegal_transition`.

**Conventions**

- Every error is `{"error":{"code","message"}}`; validation errors add `details` with one entry per field.
- 401 = missing or invalid token, 403 = valid token but not allowed, 404 = absent, 409 = conflicts
  with current state, 422 = invalid input.
- Money is rupees in the API (`"total": 250`) and integer paise in the database (`25000`).
  At most two decimals are accepted.
- An order needs a `total`, a fully priced `items` list, or both (they must agree). Without a
  `delivery_location`, the customer's registered location is used.
- `Idempotency-Key` is scoped to the customer. The same key with the same request returns the
  original order (header `Idempotent-Replayed: true`); the same key with a different request is a 409.
- Webhook signature: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw body>")>`.
  The timestamp must be within 300 s of server time. Each event ID is processed once (a replay is
  409 `duplicate_event`), and `amount` must equal the order total. A payment marks the order
  `paid` but leaves it PLACED until the restaurant accepts. Signed events of other types are
  acknowledged with 200 `{"handled":false}` and change nothing.
- Rider location: `{"lat","lng"}` about every 5 s. A rider with no ping for 60 s is offline
  for dispatch until the next ping.
- Dispatch: when an order becomes READY, the worker offers it to the nearest **online** rider
  (a ping in the last 60 s) **with a free slot**, within 5 km of the restaurant. The rider has
  30 s to accept, measured by the database clock. An ignored offer expires and the order moves to
  the next rider; the rider who ignored it is skipped for that order for 60 s. If nobody is free,
  the worker searches again every second.
- Riders see offers by polling `GET /api/riders/{id}/offers`. Accepting does not change the order
  status: the order stays READY, with `rider_id` set, until the rider marks it PICKED_UP.

## Tests

- `npm test` runs unit tests, HTTP integration tests and the workbook's database lab. Integration
  tests start the real app on a random port against a **throwaway PostgreSQL schema** and a
  random Redis prefix, so they never touch development data.
- `npm run check -- N` runs the workbook's cumulative HTTP checks against a running API (from check 5 on, the worker must run too).
- Server logs are silent during tests; `LOG_LEVEL=info npm test` shows them.

| File | Covers |
| --- | --- |
| `tests/orders.test.js` | fixture, idempotent placement (16 concurrent copies), validation, forged tokens, ownership |
| `tests/payments.test.js` | signature edge cases, tampered/stale/forged deliveries, replay, 8 concurrent deliveries, wrong amount, rollback |
| `tests/transitions.test.js` | the full rules table, check 4 path, cancellation windows, offer cleanup, 8 concurrent READY taps, rollback |
| `tests/geo.test.js` | ping storage and TTL, ownership, validation, nearest-first search, offline expiry, atomic cleanup, Redis outage |
| `tests/dispatch.test.js` | the dispatch rules called directly: nearest eligible rider, duplicate, stale and early jobs, waiting, accept (8 taps, offline, another rider), the exact deadline, expiry and cooldown, cancellation, capacity, slot reuse, the inbox |
| `tests/worker.test.js` | the background path end to end: heartbeat in `/ready`, READY to offer with no direct call, expiry to the next rider, recovery of a task claimed by a crashed relay |
| `tests/races.test.js` | two dispatchers on one database (60 orders, 50 slots), check 6, cancel against accept in both commit orders, the presence boundary |
| `tests/unit.test.js` | money, fingerprint, config, tokens, promise time |
| `tests/guards.test.js`, `tests/eta.test.js` | the workbook kit's database lab and ETA example |

## Measured results

`npm run simulate` (the workbook kit's load generator) against the API and one worker on a
laptop with local PostgreSQL 17 and Redis: 100 moving riders with capacity 2, each run starting
with no other rider online. The simulator fails the run on any double assignment or capacity
breach; none of these runs had an offer expire.

| Orders | Arriving over | Delivered | Peak orders per rider | p95 READY → accepted | Total |
| --- | --- | --- | --- | --- | --- |
| 200 | 10 s | 200 | 2 | 1.1 s | 17 s |
| 300 | 10 s | 300 | 2 | 2.1 s | 18 s |
| 300 | 60 s | 300 | 2 | 1.1 s | 67 s |

Simulated riders poll their inbox once a second, so about 1 s of each p95 is that interval.
Back-to-back runs are slower: riders from the previous run count as online for up to 60 s after
their last ping (the brief's rule), receive offers nobody answers, and each such offer waits out
its 30 s window before moving on. A 300-order run started right after another run had a p95 of
31 to 61 s, still with zero double assignments and every order delivered within 2 minutes.

## Deploy

One commit runs as two long-running processes that share one PostgreSQL database and one Redis.
Only the API needs a public HTTPS address.

| Step | Command | Notes |
| --- | --- | --- |
| Build | `npm ci --omit=dev --ignore-scripts` | Node 24 (`engines` in `package.json`); no dependency needs its install script |
| Release, once per deploy | `npm run migrate` | applies new files in `migrations/` once each, under an advisory lock |
| API | `npm start` | listens on `0.0.0.0:$PORT`; point the host's health check at `/health` |
| Worker | `npm run worker` | no port; must stay running (the API's `/ready` reports its heartbeat) |

Both processes need `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (private; `openssl rand -hex 32`)
and `WEBHOOK_SECRET=whsec_aiopen_r2_test`. The API also needs `ENABLE_EVAL=true` (evaluation only)
and `TRUST_PROXY=1` behind the host's proxy. Redis must use `maxmemory-policy noeviction`
(BullMQ needs it) and should persist data (AOF). Keep the sum of `PG_POOL_MAX` over all processes
below the database's connection limit.

The `Dockerfile` builds one image for both processes: its default command starts the API; run
the worker from the same image with the command `node src/worker.js`, and migrations with
`node scripts/migrate.mjs`.

## Project layout

```text
src/
  server.js     process entry for the API: listen, graceful shutdown
  app.js        createApp(deps): middleware order and routing
  routes.js     HTTP layer for /api (validate, call a service, respond)
  config.js     environment validated once at startup
  db.js         pg pool and the tx() helper (one client per transaction, retries 40P01/40001)
  redis.js      ioredis connections
  migrate.js    migration runner (advisory lock, schema_migrations)
  errors.js     HttpError, parse(), the single error formatter
  auth.js       JWT issue/verify, authenticate, role and self checks
  schemas.js    Zod contracts: point, money, order, status, payment event, fixture
  actors.js     evaluation fixture
  orders.js     idempotent placement, transition() state machine, the authorized order view
  dispatch.js   match, accept, expire and the rider inbox: one short locked transaction each
  relay.js      outbox relay: claims due dispatch_tasks (SKIP LOCKED + lease) and queues jobs
  jobs.js       BullMQ queue and worker, relay loop, worker heartbeat, offline-rider sweep
  worker.js     process entry for the worker (npm run worker): graceful shutdown
  payments.js   signed payment webhook: raw bytes, HMAC, replay protection
  geo.js        rider locations in Redis: pings, presence, nearest-rider search, cleanup
  notify.js     post-commit Pub/Sub wake-ups for tracking streams
  eta.js        distance and time assumptions
  health.js     liveness and readiness (database, Redis, worker heartbeat, overdue tasks)
  openapi.js    API documentation served at /docs
migrations/     SQL migrations (001_init.sql is the full data model)
scripts/        migrate, admin-token, pay (mock provider), services (no Docker), doctor, check, simulate
tests/          unit and integration tests (+ the workbook's database lab)
examples/       reference SQL and JS from the workbook kit
Dockerfile      one image for the API and the worker (see Deploy)
```

## AI usage log

This project is built with an AI pair programmer. Each day's work is reviewed and committed
by me, and verified by the tests and checks listed.

| Date | Tool | What the AI did | Verification |
| --- | --- | --- | --- |
| 2026-12-23 | Claude Code (Claude Opus 5.5) | Set up local services without Docker; wrote the Day 1 modules (config, db, auth, schemas, fixture, orders, OpenAPI), the migration runner, the tests and these docs, following the Tomato Live workbook | `npm test` 24/24, workbook checks 1–3 pass |
| 2026-12-24 | Claude Code (Claude Opus 5.5) | Wrote the Day 2 modules (payment webhook, `transition()` state machine, Redis GPS store), the mock-payment script, their tests and these docs, following workbook pages 12–15 | `npm test` 57/57, workbook check 4 passes, check 5 reaches the offers step (Day 3) |
| 2026-12-25 | Claude Code (Claude Opus 5.5) | Wrote the Day 3 modules (dispatch rules, outbox relay, BullMQ worker process with a heartbeat), the offers routes, the dispatch, worker and race tests, the Dockerfile and these docs, following workbook pages 15–21 and 27 | `npm test` 80/80; workbook checks 5 and 6 and `npm run deadlines` pass; simulator results above |
