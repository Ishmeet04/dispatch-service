# Tomato Live

Order dispatch and live-tracking backend for a food-delivery city. A paid order that is
ready gets offered to the nearest free rider within seconds; no order can go to two riders,
no rider can carry more than their capacity, and the customer watches the rider move with
an updating ETA.

**Stack:** Node.js 24 · Express 5 · PostgreSQL 17 · Redis (GEO, Pub/Sub) · BullMQ 5 · Zod 4 · JWT

> **Status: Day 1 of 5.** The foundation, authentication and idempotent order placement are done.
> See [Feature status](#feature-status) and [ARCHITECTURE.md](ARCHITECTURE.md).

## Feature status

| Requirement | Status | Code |
| --- | --- | --- |
| M1 Auth and roles, input validation, one error format | ✅ Day 1 | `src/auth.js`, `src/schemas.js`, `src/errors.js` |
| M2 Order state machine, idempotent creation | 🟡 creation ✅ Day 1 · transitions Day 2 | `src/orders.js` |
| M3 Rider locations in Redis GEO, offline after 60 s | ⏳ Day 2 | `src/geo.js` |
| M4 Dispatch: nearest rider, 30 s offers, capacity-safe | ⏳ Day 3 | `src/dispatch.js`, `src/relay.js`, `src/worker.js` |
| M5 Live tracking over SSE with ETA | ⏳ Day 4 | `src/tracking.js` |
| M6 Signed, idempotent payment webhook | ⏳ Day 2 | `src/payments.js` |
| M7 AI support from real order data | ⏳ Day 4 | `src/support.js` |
| G1 Integration tests for dispatch races | ⏳ Day 3 | `tests/` |
| G2 Simulator: 200 orders, 100 moving riders | ⏳ Day 5 | `scripts/simulate.mjs` |
| Bonus: batching, surge radius, rate limiting | ⏳ Day 5 | |

## Five-day plan

| Day | Scope | Evidence |
| --- | --- | --- |
| 1 · 23 Dec | Config, PostgreSQL pool and transactions, migration, JWT roles, evaluation fixture, idempotent orders, OpenAPI | Checks 1–3, 16-way concurrent retry test |
| 2 · 24 Dec | Payment webhook, state machine and cancellation, READY outbox row, GPS ingestion | Check 4, forged/replayed webhooks, offline rider |
| 3 · 25 Dec | Outbox relay, BullMQ worker, slot reservation, 30 s expiry, acceptance, first deployment | Checks 5–6, deadline run, race tests |
| 4 · 26 Dec | ETA, SSE tracking with replay, grounded support assistant | Checks 7–8, reconnect test |
| 5 · 27 Dec | Load simulation, bonuses, final docs, live smoke test | Measured results, public links |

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

Create the schema, start the API and verify:

```sh
npm run migrate                 # applies migrations/*.sql once each
npm start                       # http://127.0.0.1:8000/docs
npm test                        # unit + integration tests
npm run check -- 3              # workbook HTTP checks 1..3 against the running API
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

## API (implemented so far)

| Method and path | Who | Success | Errors |
| --- | --- | --- | --- |
| `GET /health` | public | 200 `{"status":"ok"}` | |
| `GET /ready` | public | 200 when PostgreSQL and Redis answer | 503 |
| `GET /docs`, `GET /openapi.json` | public | Swagger UI and the OpenAPI 3 spec | |
| `POST /api/eval/actors` | public, only if `ENABLE_EVAL=true` | 200 actors with tokens | 422 |
| `POST /api/orders` + `Idempotency-Key` | customer | 201 new order · 200 retry of the same request | 400 no key · 401 · 403 · 409 key reused for a different order · 422 |
| `GET /api/orders/{id}` | owning customer or restaurant, assigned rider, admin | 200 | 401 · 403 · 404 |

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

## Tests

- `npm test` runs unit tests, HTTP integration tests and the workbook's database lab. Integration
  tests start the real app on a random port against a **throwaway PostgreSQL schema** and a
  random Redis prefix, so they never touch development data.
- `npm run check -- N` runs the workbook's cumulative HTTP checks against a running API.

## Project layout

```text
src/
  server.js     process entry: listen, graceful shutdown
  app.js        createApp(deps): middleware order and routing
  routes.js     HTTP layer for /api (validate, call a service, respond)
  config.js     environment validated once at startup
  db.js         pg pool and the tx() helper (one client per transaction, retries 40P01/40001)
  redis.js      ioredis connections
  migrate.js    migration runner (advisory lock, schema_migrations)
  errors.js     HttpError, parse(), the single error formatter
  auth.js       JWT issue/verify, authenticate, role and self checks
  schemas.js    Zod contracts: point, money, order, fixture, Idempotency-Key
  actors.js     evaluation fixture
  orders.js     idempotent placement and the authorized order view
  eta.js        distance and time assumptions
  health.js     liveness and readiness
  openapi.js    API documentation served at /docs
migrations/     SQL migrations (001_init.sql is the full data model)
scripts/        migrate, admin-token, services (no-Docker), doctor, check, simulate
tests/          unit and integration tests (+ the workbook's database lab)
examples/       reference SQL and JS from the workbook kit
```

## AI usage log

This project is built with an AI pair programmer. Each day's work is reviewed and committed
by me, and verified by the tests and checks listed.

| Date | Tool | What the AI did | Verification |
| --- | --- | --- | --- |
| 2026-12-23 | Claude Code (Claude Opus 5.5) | Set up local services without Docker; wrote the Day 1 modules (config, db, auth, schemas, fixture, orders, OpenAPI), the migration runner, the tests and these docs, following the Tomato Live workbook | `npm test` 24/24, workbook checks 1–3 pass |
