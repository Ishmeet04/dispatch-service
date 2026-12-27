# Dispatch results

Measured on 26 Dec 2026 with the code in the commit that adds this file. The numbers come from
two independent sources:

- the **simulator** (`npm run simulate`), a separate client that places, pays, readies, accepts and
  delivers orders over HTTP and fails on any non-2xx answer or a second rider for one order;
- the **audit** (`npm run audit`), which reads PostgreSQL afterwards and replays every rider's load
  from the `events` table.

## Setup

| | |
|---|---|
| Machine | Apple M2 (8 cores), 8 GB RAM, macOS 26.2, everything on one laptop |
| Runtime | Node.js 24.22.2, PostgreSQL 17.4, Redis 8.12.2 |
| Processes | API (`npm start`) and worker (`npm run worker`) as two separate processes |
| Settings | defaults from `.env.example`: rate limits **on**, 30 s offer window, 60 s GPS freshness, 5 km radius (10 km in surge), rider capacity 2 |
| Data | each run creates its own riders, restaurants and customers; runs were 60+ s apart so earlier riders were offline |

## Runs

| Run | Orders | Riders | Arrivals over | Delivered | Double assignments | Peak orders per rider | READY → offer p50 / p95 | READY → accept p95 | Expired offers | Surge offers | Riders who carried two | Time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Smoke | 6 | 3 | 3 s | 6 / 6 | 0 | 2 of 2 | not recorded (audit passed) | 0.99 s | 0 | 0 | not recorded | 10.1 s |
| A (brief's G2) | 200 | 100 | 10 s | 200 / 200 | 0 | 2 of 2 | 0.13 s / 0.21 s | 1.10 s | 0 | 0 | 75 | 17.1 s |
| B (evaluation shape) | 300 | 100 | 100 s | 300 / 300 | 0 | 2 of 2 | 0.12 s / 0.21 s | 1.10 s | 0 | 0 | 44 | 107.2 s |
| C (burst) | 300 | 100 | 0 s | 300 / 300 | 0 | 2 of 2 | 0.81 s / 7.63 s | 8.41 s | 0 | 298 | 100 | 16.2 s |

- **Failed requests: 0 in every run.** The simulator stops at the first non-2xx answer, and the
  API and worker logged no warnings or errors (1,616 log lines).
- **READY → offer** is measured inside the database (READY event to first `offered` event).
  **READY → accept** includes the simulated rider's own polling (once a second), so most of it
  is the rider, not the server.
- **Run B** is the brief's evaluation: 100 riders, 300 orders within 2 minutes.
- **Run C** asks for more than the fleet can hold at once: 300 orders, 100 riders x 2 slots =
  200 slots. The last orders wait for a rider to finish a delivery, which is why its p95 is
  about 8 s. The backlog stayed at 10 or more, so 298 of 300 offers were made with the surge
  radius. Every order was still delivered, and no rider ever held a third.
- The simulator's riders accept every offer within about a second, so these runs never use the
  30-second expiry. That path is covered by the tests and by `npm run deadlines` on the real clock.

## Audit evidence (run B)

```json
{
  "since": "2026-12-26T15:12:30.000Z",
  "orders": 300,
  "delivered": 300,
  "cancelled": 0,
  "open": 0,
  "offers": 300,
  "expired_offers": 0,
  "surge_offers": 0,
  "ready_to_offer_p50_s": "0.119",
  "ready_to_offer_p95_s": "0.213",
  "ready_to_accept_p95_s": "1.104",
  "events_replayed": 900,
  "riders_with_offers": 49,
  "peak_live_offers_per_rider": 2,
  "peak_orders_carried_per_rider": 2,
  "riders_who_carried_two": 44,
  "violations": {
    "one rider per order (offers)": 0,
    "one rider per order (events)": 0,
    "assignment event matches the accepted offer": 0,
    "one live offer per order (now)": 0,
    "no rider over capacity (now)": 0
  }
}
AUDIT PASSED: no order had two riders, no rider went over capacity
```

What the audit checks ([scripts/audit.mjs](../scripts/audit.mjs)):

1. **One rider per order, from offers:** no order has two offers with `accepted_at` set.
2. **One rider per order, from events:** no order has two `assignment` events, and each one names
   the rider of the accepted offer.
3. **Now:** no order holds two live offers, and no rider holds more live offers than their capacity.
4. **History replay:** walks the `events` table in `seq` order. `offered` takes a slot; the next
   `expired`, `DELIVERED` or `CANCELLED` of the same order frees it. The rider's load must never
   pass their capacity, every acceptance must go to the rider holding the offer, and the replay's
   end state must equal the live offers stored now. For one rider, `seq` order is commit order:
   every path that takes or frees a slot locks the rider row first and writes its event in the
   same transaction.

The same audit over the whole local database (1,639 orders and 5,289 events since 21 Dec,
including every test run) also passed.

## Live deployment

On 27 Dec 2026 against https://app-production-235619ab.up.railway.app (Railway, Amsterdam region; the API and the worker as two
processes in one container, PostgreSQL and Redis as separate services; rate limits on). The
clients ran on a laptop in India, so every request crossed the internet.

| Check | Result |
| --- | --- |
| `/ready` | database ok, Redis ok, worker ok, 0 overdue tasks |
| `BASE_URL=… npm run check -- 8` | checks 1–8 pass |
| `BASE_URL=… node scripts/check.mjs 5 --deadlines` | late accept refused and the offer moved on; a closer but silent rider skipped after 62 s |
| `BASE_URL=… npm run simulate -- 300 100 100` | 300 of 300 delivered in 111.8 s, peak 2 orders per rider, p95 READY → accepted 2.81 s |

```json
{
  "orders": 300,
  "riders": 100,
  "spread": 100,
  "gps": 2300,
  "readyRequests": 300,
  "accepted": 300,
  "delivered": 300,
  "peakObservedPerRider": 2,
  "p95ReadyRequestToAcceptMs": 2810,
  "elapsedSeconds": 111.8
}
```

The simulator fails the run on any second rider for one order or any capacity breach, so this
run had neither. The p95 is higher than on the laptop because each step (poll the inbox, tap
accept) is a round trip from India to Amsterdam. The database audit was not run against the
live database: it has no public address, so the audit has to run inside Railway's network
(`railway ssh --service app -- node scripts/audit.mjs`, which needs an SSH key registered with
Railway).

## Reproduce

```sh
npm run services -- start && npm run migrate
npm start                      # terminal 1
npm run worker                 # terminal 2
# terminal 3: wait 60 s between runs so the previous run's riders go offline
S=$(date -u +%FT%TZ); npm run simulate -- 300 100 100; npm run audit -- --since $S
```

Arguments are `orders riders arrival-seconds` (defaults 200 100 10). Use a practice database:
open orders from older experiments can compete for the simulator's riders.
