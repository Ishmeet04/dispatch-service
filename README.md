# Tomato Live practice kit

Build the Node.js backend yourself using the accompanying 34-page guide. This kit starts an Express server with health and Swagger UI. The business routes, worker, relay and support tools are exercises. Only HTTP check 1 should pass on the untouched starter.

## Run the first lab

Use Node.js 24, npm, Docker with Compose v2, and a terminal in this folder. The ports below are bound to the local machine for the data services. Use a dedicated practice setup with synthetic data.

```sh
npm ci
cp -n .env.example .env
openssl rand -hex 32
```

Paste the generated private value into JWT_SECRET in .env. The mock payment key in the example is public. Keep it separate from JWT_SECRET. Never commit .env.

```sh
docker compose up -d --wait
npm run doctor
npm test
npm start
```

Open [Swagger UI](http://127.0.0.1:8000/docs). From another terminal in this directory, run `npm run check -- 1`. The project loads .env through Node’s built-in environment file support. Use `docker compose stop` when finished. The named volumes retain your data.

## What you have

| Path | Why read it |
| --- | --- |
| src/server.js | The first running endpoint, OpenAPI JSON and Swagger UI. |
| examples/schema.sql | Reference migration for an empty PostgreSQL database. It is never applied to your application by a test. |
| examples/tx.js | A transaction using one checked-out pg client. |
| examples/geo.js | GEOADD, short-lived presence keys, GEOSEARCH and PTTL. |
| examples/claim.sql | A batch of outbox tasks leased before calling BullMQ. |
| examples/reserve.sql, arm.sql | Reserve one slot, then attach that offer’s expiry to the pending task in the same transaction. |
| examples/accept.sql, rematch.sql | A guarded acceptance and a separate task replacement for the expiry path. Follow the locking and state checks on pages 18–20. |
| examples/eta.js | Haversine distances and the assumptions behind the ETA. |
| tests/guards.test.js | Concurrent database examples using a fresh random schema in the local test DB. No HTTP worker is started. |
| tests/eta.test.js | Worked example of an ETA falling from 246 to 106 seconds. |
| scripts/doctor.mjs | Local infrastructure probe. It creates and deletes only its temporary Redis keys and randomly named BullMQ queue. |
| scripts/check.mjs | Eight cumulative HTTP checks and an optional real-time deadline exercise. |
| scripts/simulate.mjs | Local load generator. Simulated riders post moving coordinates every five seconds and poll their offers. |

Use `npm run doctor` and `npm test` before writing the API. They use PostgreSQL on 55432 and Redis on 56379 by default. A local DB role needs permission to create a test schema. Keep services running. To create the actual application schema after studying page 6, run this once on an empty project database, or substitute your own initial migration.

```sh
docker compose exec -T postgres psql -U tomato -d tomato -1 -v ON_ERROR_STOP=1 < examples/schema.sql
```

If you prefer typing everything from scratch, use the kit as a reference folder. Copy the package scripts and dependencies as needed. Write your own README and document your decisions and results before publishing.

## HTTP milestones

Run `npm run check -- N` with the chosen number. To override the default port, use `npm run check -- 1 3000`. The local checker creates accounts and orders. It follows the guide's response conventions. The challenge brief only specifies some of the request and response fields. The checker does not predict a score.

| N | Page | What to implement |
| --- | --- | --- |
| 1 | 4 | Health and documentation. |
| 2 | 9 | Evaluation fixture and signed actor tokens. |
| 3 | 11 | Order validation, ownership and idempotency. |
| 4 | 13 | Webhook, payment gate, legal transitions, cancellation and the READY outbox row. |
| 5 | 20 | GPS, asynchronous dispatch, offers, acceptance and delivery. |
| 6 | 21 | Capacity, duplicate accepts and cleanup. |
| 7 | 23 | Authenticated SSE and changing ETA. |
| 8 | 24 | Read-only support tools and delay classification. |

From step 5 onward, create src/worker.js and run `npm run worker` in a second terminal. Keep `npm start` running and run checks in a third terminal. Run `npm run deadlines` separately to test a late tap, rotation to rider B, and a new order after rider A has been silent for at least 60 seconds. This takes just over a minute. It samples behavior after each deadline. Use database tests for exact edge cases.

## Local simulation

Run one scenario at a time on isolated services. Let previous riders go offline for at least 60 seconds and resolve old unfinished orders before another run. The simulation uses 5 restaurants, one customer per order and capacity 2. It polls roughly every second, uses simplified pickup and delivery delays and limits concurrent requests to 36.

```sh
npm run simulate -- 6 3 3
npm run simulate
npm run simulate -- 300 100 100
```

The three parameters are orders, riders and the arrival window in seconds. Defaults are 200, 100 and 10. The output reports what the client observed. A successful run requires all deliveries within the 120-second observation window. Check committed database events too. Client timings include network and polling delays and are insufficient to establish a production throughput guarantee.

## Before your submission

Use an isolated test deployment with a public HTTPS API and a private worker. Set both services to the same PostgreSQL and Redis endpoints. Enable the fixture only for evaluation. Document the example bodies, cancellation policy and whether you use a local intent classifier. Include links to your own live API, /docs and public repository after testing them. Keep the guide private if you prefer.
