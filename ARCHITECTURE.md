# Architecture

Tomato Live is one repository deployed as two Node.js processes that share PostgreSQL and Redis
(on Railway both run in one container; see the README's Deploy section):
the **API** (HTTP, the SSE gateway and the support assistant) and the **worker** (outbox relay +
BullMQ consumer). Section titles say which day of the build added each part.

## System

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider apps] -->|HTTPS + JWT| API
  P[Mock payment provider] -->|signed webhook| API
  subgraph apiProc [API process]
    API[Express API<br/>JWT, validation, rate limits]
    SSE[SSE gateway]
    SUP[Support assistant<br/>intent + tools]
  end
  API -->|orders, payments, offers,<br/>outbox rows, events| PG[(PostgreSQL<br/>source of truth)]
  API -->|GEOADD + 60 s presence,<br/>PUBLISH wake-ups, token buckets| R[(Redis)]
  SUP -->|get_order, classify_delay| PG
  subgraph workerProc [Worker process]
    RL[Outbox relay] --> Q[[BullMQ queue]]
    Q --> W[Dispatch jobs]
  end
  PG -->|claim due tasks| RL
  W -->|rank nearby riders,<br/>heartbeat every 5 s| R
  W -->|reserve slot, offer,<br/>expire, rematch| PG
  R -->|Pub/Sub wake-ups| SSE
  SSE -->|live status, location, ETA| C
```

**Division of responsibility.** PostgreSQL decides *who owns what*: orders, payments, offers and
rider slots, protected by constraints and row locks. Redis answers *who is nearby right now*:
the latest GPS point per rider and a 60-second presence key. BullMQ wakes the worker outside any
HTTP request. A notification over Redis Pub/Sub is only a prompt to re-read the database, so a
lost message never corrupts state.

## Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer, Idempotency-Key
  PLACED --> ACCEPTED: restaurant, only after payment
  ACCEPTED --> READY: restaurant, writes outbox task
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider, frees the slot
  PLACED --> CANCELLED: customer or restaurant
  ACCEPTED --> CANCELLED: customer or restaurant
  READY --> CANCELLED: restaurant, closes any offer
  DELIVERED --> [*]
  CANCELLED --> [*]
```

A rider *accepting an offer* does not change the order status. The order stays READY until the
rider collects the food, so an offer can expire and move to another rider while the food waits.
All of these moves are implemented in `transition()` (Day 2); offers are created, accepted and
expired by the dispatch code ([Dispatch](#dispatch-day-3), Day 3).

## Data model

```mermaid
erDiagram
  actors ||--o| riders : "rider profile"
  actors ||--o{ orders : "customer / restaurant"
  orders ||--o| payments : "one success"
  orders ||--o{ offers : "invitations"
  riders ||--o{ offers : "holds a slot"
  orders ||--o| dispatch_tasks : "next action"
  orders ||--o{ events : "history"
  actors { uuid id PK
           text role
           float lat
           float lng }
  riders { uuid id PK
           smallint capacity }
  orders { uuid id PK
           uuid customer_id FK
           uuid restaurant_id FK
           text idem_key
           text fingerprint
           bigint total_paise
           text status
           timestamptz paid_at
           timestamptz promised_at }
  payments { text event_id PK
             uuid order_id FK
             bigint amount_paise }
  offers { uuid id PK
           uuid order_id FK
           uuid rider_id FK
           smallint slot
           text state
           timestamptz expires_at
           timestamptz accepted_at
           float distance_km
           bool surge }
  dispatch_tasks { uuid order_id PK
                   uuid rev
                   text kind
                   uuid offer_id
                   timestamptz due_at
                   timestamptz lease_until }
  events { bigint seq PK
           uuid order_id FK
           text kind
           text status
           uuid rider_id }
```

### Which constraint prevents which bug

| Constraint | Prevents |
| --- | --- |
| `UNIQUE (customer_id, idem_key)` on orders | Two orders from one retried checkout, even when 16 copies race |
| `CHECK (status IN ('PLACED','CANCELLED') OR paid_at IS NOT NULL)` | An unpaid order moving past PLACED, even by a buggy handler |
| `payments.event_id` PK, `payments.order_id` UNIQUE | A replayed webhook or a second payment for the same order |
| `CHECK (slot BETWEEN 1 AND rider_capacity)` + FK `(rider_id, rider_capacity)` | Slot 3 for a capacity-2 rider, or a fabricated capacity |
| `one_live_slot` partial unique index | Two live offers in the same rider slot (capacity breach) |
| `one_live_order` partial unique index | Two live offers for one order (double assignment) |
| `one_winner` partial unique index | An order being accepted twice, ever |
| `dispatch_tasks.order_id` PK + fresh `rev` | Duplicate or stale queue jobs changing anything |

`migrations/001_init.sql` holds the model above. `migrations/002_offer_distance.sql` (Day 4)
adds `offers.distance_km` and `offers.surge`, what dispatch knew when it made the offer, and a
partial index for the surge backlog count.

## Placing an order idempotently (Day 1)

```mermaid
sequenceDiagram
  participant A as Customer app
  participant E as Express
  participant D as PostgreSQL
  A->>E: POST /api/orders + Idempotency-Key
  E->>E: verify JWT, role = customer, validate body (Zod)
  E->>E: fingerprint = sha256(normalized request)
  E->>D: BEGIN, check restaurant
  E->>D: INSERT ... ON CONFLICT (customer_id, idem_key) DO NOTHING RETURNING id
  alt a row came back: this request won
    E->>D: INSERT event PLACED, COMMIT
    E-->>A: 201 Created + order
  else no row: the key already exists
    E->>D: SELECT id, fingerprint (fresh snapshot sees the winner)
    alt same fingerprint
      E-->>A: 200 OK + original order (Idempotent-Replayed: true)
    else different request
      E-->>A: 409 idempotency_conflict
    end
  end
```

The unique constraint resolves the race. A "look it up first, insert if missing" approach lets
two concurrent requests both see nothing and both insert. Here the losing INSERT waits for the
winner to commit, then does nothing, and the next statement reads the winner's row.

## Payment webhook (Day 2)

```mermaid
sequenceDiagram
  participant P as Payment provider
  participant E as Express
  participant D as PostgreSQL
  P->>E: POST /api/payments/webhook (raw bytes + X-Signature)
  E->>E: express.raw keeps a Buffer (registered before express.json)
  E->>E: |now - t| <= 300 s and HMAC-SHA256(secret, "t.body") == v1 (constant time)?
  alt missing, wrong or stale signature
    E-->>P: 401 invalid_signature (nothing parsed, nothing stored)
  else valid
    E->>E: JSON.parse + Zod (400 bad_json / 422)
    E->>D: BEGIN, SELECT order FOR UPDATE
    E->>D: event seen? already paid? still PLACED? amount = total?
    alt a check fails
      E-->>P: 409 duplicate_event / already_paid / order_not_payable / amount_mismatch
    else
      E->>D: INSERT payment ON CONFLICT DO NOTHING, UPDATE paid_at, INSERT event, COMMIT
      E->>E: PUBLISH <ns>.orders (after commit)
      E-->>P: 200 handled
    end
  end
```

**Why verify the bytes and not the parsed JSON.** Re-serializing an object can change spacing,
key order or number formatting, so the HMAC would not match what the provider signed. Verifying
first also means unauthenticated input never reaches the JSON parser or the database.

**Three layers against replays.** The signed timestamp limits a captured request to 300 seconds.
Inside that window, `payments.event_id` (primary key) lets each event through once. And
`payments.order_id` (UNIQUE) plus the `paid_at` check refuse a second payment for one order. All
deliveries for an order queue on its row lock, so 8 concurrent copies of one event give one 200
and seven 409s (tested).

## Status transitions (Day 2)

`transition()` runs in one transaction:

1. **Lock** in the global order used by every writer: order → dispatch task → rider → offer.
   Dispatch, acceptance and expiry (Day 3) also lock the order first, so while a transition holds
   it, the order's offers cannot change underneath it.
2. **Decide** with the pure function `transitionError()`: ownership (403) → is the move legal
   from the current status (409 `illegal_transition`) → is it this role's move (403) → guards
   (409 `payment_required`, `rider_not_assigned`).
3. **Apply**: update the status and `status_at`; for READY insert the `match` task (the outbox
   row); for PICKED_UP, DELIVERED and CANCELLED delete pending work; on DELIVERED or CANCELLED
   close the live offer (FINISHED or CANCELLED), which frees the rider's slot; append a status
   event.
4. **After COMMIT**, publish the order ID on `<ns>.orders` to wake tracking streams.

Because the task is written in the same transaction as READY, there is no moment where the order
is READY but nothing will look for a rider. A failure in step 3 rolls back the status as well
(tested by injecting a failure into the task insert).

## Rider locations (Day 2)

| Redis key | Type | Holds | Expiry |
| --- | --- | --- | --- |
| `<ns>:geo` | GEO (sorted set) | latest point per rider | never as a whole |
| `<ns>:live:<rider>` | string | `{"lat","lng","at"}`, `at` = server receipt time | 60 s after the last ping |
| `<ns>.gps` | Pub/Sub channel | rider ID after each ping | not stored |

- **Write path:** one MULTI/EXEC per ping: `GEOADD` (longitude first), `SET … PX 60000`,
  `PUBLISH`. MULTI does not roll back a failed command, so every reply is checked; any failure is
  a retryable 503. Pings never touch PostgreSQL: 100 riders are about 20 writes/s and 1,000
  riders about 200 writes/s, all in Redis memory.
- **Read path (dispatch, Day 3):** `candidates()` runs `GEOSEARCH … BYRADIUS 5 km ASC WITHDIST`
  over the whole radius, then `PTTL` on each rider's presence key in one pipeline. Only riders
  with time left are returned. Each carries `liveUntil` = PostgreSQL's clock read *before* the
  search + the TTL read *after* it, a deadline that is never later than the real expiry.
- **Offline:** a silent rider's presence key expires after 60 s, so searches skip them at once.
  Their point is then removed by a Lua script that checks `EXISTS` and calls `ZREM` atomically,
  so a rider who pings during cleanup is never dropped. `sweepStale()` walks the set in ZSCAN
  batches for a periodic job. Correctness never depends on cleanup.
- **Scaling further:** shard the GEO set by city or region (one key per city) to keep each
  search small, and run Redis with replicas. The write path stays O(log N) per ping.

## Dispatch (Day 3)

The worker process (`npm run worker`) runs four loops: the outbox relay, a BullMQ worker that
runs `match` and `expire` jobs (8 at a time by default), a heartbeat, and a sweep that removes
offline riders from the GEO set. The API serves the rider's side: the offers inbox and the
accept tap. Every step that changes who owns what is one short PostgreSQL transaction that
locks rows in the global order (order → dispatch task → rider → offer). Redis is read before
that transaction and only ranks riders.

### One order, from READY to a rider

```mermaid
sequenceDiagram
  participant S as Restaurant
  participant A as API
  participant D as PostgreSQL
  participant L as Relay (worker)
  participant Q as BullMQ queue
  participant W as Dispatch job (worker)
  participant G as Redis GEO
  participant R as Rider app
  S->>A: POST /api/orders/{id}/status READY
  A->>D: one transaction: status READY + match task (rev 1)
  A-->>S: 200 READY
  L->>D: claim due tasks (SKIP LOCKED), lease until due + 5 s
  L->>Q: job match {orderId, rev 1}
  Q->>W: run match
  W->>D: still rev 1 and READY? read the pickup point
  W->>G: GEOSEARCH 5 km nearest first, PTTL of each presence key
  W->>D: plain read: which of them have a free slot and no cooldown?
  W->>D: nearest first, one transaction each: lock order, task, rider, reserve the lowest free slot
  W->>D: same transaction: the task becomes expire (rev 2), due at expires_at
  R->>A: GET /api/riders/{id}/offers (polled)
  A-->>R: offer_id, order_id, seconds_left
  R->>A: POST /api/riders/{id}/offers/{offerId}/accept
  A->>D: lock order, task, rider, offer, then a guarded UPDATE timed by clock_timestamp()
  A->>D: delete the task, record the assignment, COMMIT
  A-->>R: 200 order with rider_id (still READY)
```

**The dispatch task.** Each order has at most one `dispatch_tasks` row: its next background
step. Every change writes a fresh random `rev`. A queued job carries only `{orderId, rev}` and
changes nothing unless the row still has that revision, so a duplicate, retried or late job is
harmless.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> match: READY commits, due now
  match --> expire: offer reserved, new rev, due at expires_at
  expire --> match: offer expired, new rev, due now
  expire --> [*]: accepted or cancelled, row deleted
  match --> [*]: cancelled, row deleted
  note left of match
    Nobody free: same task, new rev, due in 1 s
  end note
```

**Offers.** An offer holds one of the rider's slots while it is OPEN or ACCEPTED.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> OPEN: worker reserves a slot
  OPEN --> ACCEPTED: rider taps within 30 s
  OPEN --> EXPIRED: 30 s passed
  OPEN --> CANCELLED: restaurant cancels
  ACCEPTED --> CANCELLED: restaurant cancels before pickup
  ACCEPTED --> FINISHED: order DELIVERED
```

### Why an order never gets two riders

| Layer | What it stops |
| --- | --- |
| One task row per order (`dispatch_tasks.order_id` is the primary key), a fresh `rev` on every change | A duplicate, retried or late job acting twice: it reads a different `rev` and returns `stale` |
| Every step locks the order row first | Two workers matching one order at once: the second waits, then sees the new `rev` |
| `one_live_order` partial unique index | A second OPEN or ACCEPTED offer for one order, even from a code path that skipped the checks: `ON CONFLICT DO NOTHING` returns no row |
| `one_winner` partial unique index | An order accepted twice, ever |
| The tap is a guarded `UPDATE … WHERE state = 'OPEN' AND clock_timestamp() < expires_at` on locked rows, and must change exactly one row | Repeated taps: eight at once give one 200 and seven 409 `offer_closed` (tested) |

A rider can only accept an offer made to them (any other offer ID is 404), and an order has at
most one live offer, so two riders could only both accept if two live offers existed, which
`one_live_order` makes impossible.

### Why a rider never carries more than their capacity

- An offer takes a slot when it is **created**, not when it is accepted. Slots are numbered
  1 to capacity, and OPEN and ACCEPTED offers both hold one, so a rider who accepts everything
  still cannot go over.
- `RESERVE` runs after locking the rider row and picks the lowest free slot in a new statement,
  which sees every slot committed while it waited. Two orders matched to one rider at the same
  moment queue on that lock; the second gets the next slot or none.
- The schema enforces it regardless: `one_live_slot` (one live offer per rider slot),
  `CHECK (slot BETWEEN 1 AND rider_capacity)`, and the foreign key
  `(rider_id, rider_capacity) → riders(id, capacity)`, which rejects a made-up capacity.
- A slot is freed when the offer expires, the order is cancelled, or the order is DELIVERED.
- Tested: five concurrent matches for one capacity-2 rider produce slots 1 and 2 only; two
  workers dispatching 60 orders to 25 riders of capacity 2 never exceed 2 per rider.

### A tap after the 30 seconds

`expires_at` is set from the database clock when the offer is created (one `clock_timestamp()`
for both `created_at` and `expires_at`). The tap compares a fresh `clock_timestamp()`, read after
all lock waits, against it. The queue's timer never decides whether a tap was in time.

| Situation | Result |
| --- | --- |
| Tap before `expires_at` | 200, assigned; the expiry task is deleted, so the queued expiry job finds nothing to do |
| Tap at or after `expires_at`, before the expiry job ran | 409 `offer_expired` (tested at the exact deadline) |
| Tap after the expiry job ran | 409 `offer_expired`; the order has already been offered to the next rider |
| Tap and expiry job at the same moment | Both lock the same rows, so one runs after the other and both use the same clock rule |
| Expiry job fires before the database deadline | It hands the task back; the relay re-queues it with the time left |
| Rider's last ping more than 60 s old | 409 `rider_offline`, even inside the 30 s |
| The rider who let the offer expire | Skipped for that order for 60 s, so the order does not bounce straight back |

### Outbox relay and leases

The READY transaction writes the order's first task, and every later step rewrites the same row
in the transaction that makes the change. The relay turns rows into queue jobs:

1. **Claim** (one auto-committed statement, every 200 ms, up to 100 rows): select rows whose
   lease has passed `FOR UPDATE SKIP LOCKED`, set `lease_until = greatest(now, due_at) + 5 s`,
   and return the delay until `due_at`. Several relays claim different rows without waiting
   for each other.
2. **Publish** a BullMQ job `{orderId, rev}` with that delay, a fresh job ID, and 4 attempts
   with exponential backoff from 250 ms.
3. **Run:** the job re-reads the task under lock. If it changes the task, it writes a new `rev`
   and resets the lease to `-infinity`, so the next relay pass publishes the next step.

If anything between claim and run is lost (the relay crashes after claiming, Redis loses the
job, or the worker dies mid-job and its transaction rolls back), the row keeps its old `rev`
and its lease runs out 5 s after `due_at`. The relay then claims and publishes the same revision
again (tested). Whichever copy runs second returns `stale`.

### Worker health

The worker sets `<ns>:worker` every 5 s with a 15 s expiry. `GET /ready` checks PostgreSQL,
Redis and that key (each probe with a 2 s timeout) and returns 503 unless all three are ok. It
also reports `dispatch.overdue_tasks` and `oldest_overdue_seconds`: tasks that were due more
than 5 s ago and have not been handled. A healthy worker keeps both at zero, because an order
that finds nobody re-arms itself every second. Point the host's restart check at `/health`: a
stopped worker is no reason to restart the API.

### Scaling dispatch

- **More workers:** run more worker processes against the same database and Redis. SKIP LOCKED
  gives each relay different rows, BullMQ spreads jobs, and row locks serialize work per order
  and per rider. Two workers on one database are tested (`tests/races.test.js`).
- **Per worker:** `WORKER_CONCURRENCY` jobs at once (default 8). A job holds a database
  connection only during its short transactions. Keep the sum of `PG_POOL_MAX` over all
  processes below the database's connection limit.
- **Cost per order:** one GEOSEARCH and one PTTL pipeline in Redis, a few plain reads and two
  short transactions (reserve, accept) in PostgreSQL, and a share of the relay's batched claims.
- **Measured** ([docs/RESULTS.md](docs/RESULTS.md)): one worker handled 300 orders over 100 s
  with a p95 of 0.21 s from READY to the first offer, and a 300-order burst with every order
  delivered. Tomato's 50,000 orders a day average 0.6 a second; a dinner peak at ten times that
  is about 6 a second.
- **What grows first:** orders waiting for a rider are re-checked every second, and the relay
  polls every 200 ms. Next steps: wake waiting orders when a rider pings or delivers instead of
  polling, and shard the GEO set by city.

### Proving it: the audit (Day 4)

`npm run audit -- --since <ISO time>` reads PostgreSQL after a run and fails if any order was
accepted by two riders, if any order has two live offers, or if any rider holds more than their
capacity. It also replays every rider's load from the `events` table in `seq` order: `offered`
takes a slot, and the next `expired`, `DELIVERED` or `CANCELLED` of the same order frees it. For
one rider, `seq` order is commit order, because every path that takes or frees a slot locks the
rider row first and writes its event in the same transaction. Results:
[docs/RESULTS.md](docs/RESULTS.md).

## Live tracking (Day 4)

`GET /api/orders/{id}/track` is a Server-Sent Events stream for the owning customer or an admin.
Every frame carries the same order view as `GET /api/orders/{id}`: status, the assigned rider's
point while the order is open, `rider_online`, `eta_seconds` and `eta`.

```mermaid
sequenceDiagram
  participant C as Customer app
  participant A as API (SSE gateway)
  participant PG as PostgreSQL
  participant R as Redis
  participant RA as Rider app
  C->>A: GET /api/orders/ID/track with a Bearer token
  A->>PG: load the order and check the owner (401, 403, 404 before any stream)
  A->>PG: order row + status events after the cursor
  A->>R: rider presence key (point, 60 s expiry)
  A-->>C: event snapshot, id = last seq, the full view with ETA
  RA->>A: POST /api/riders/ID/location
  A->>R: GEOADD, SET PX 60000, PUBLISH ns.gps
  R-->>A: Pub/Sub message with the rider ID
  A->>PG: re-read the order and the rider's route
  A-->>C: event location (no id), new point and ETA
  Note over A,C: A status change publishes on ns.orders after COMMIT and becomes event status, id = seq
  Note over C,A: Reconnect with Last-Event-ID replays the missed status events, then a snapshot
```

- **Frames:** `snapshot` (first frame, after a replay, and when payment or assignment changes
  without a status change), `status` (one per lifecycle change, `id:` = the event's `seq`) and
  `location` (the rider moved, went silent or came back, or their route changed; no `id`). The
  stream ends after DELIVERED or CANCELLED.
- **Notifications only wake a re-read.** Each API process has one Redis subscriber for
  `<ns>.orders` and `<ns>.gps`. A message says "something changed"; the frame is always built
  from a fresh database read, so a lost message costs at most the 5-second refresh.
- **Reconnects:** the browser's EventSource resends the last `id:` as `Last-Event-ID`. The stream
  replays the status events after it (marked `historical`), then sends a current snapshot. An ID
  from the future or a malformed one is ignored.
- **Slow clients:** frames wait for `drain` when the socket buffer is full, and a client stalled
  for 30 s is dropped. An idle stream gets a comment every 15 s so proxies keep it open. The
  response sets `X-Accel-Buffering: no` and `Cache-Control: no-transform`.

### ETA

`src/eta.js`. Straight-line distance at 20 km/h (180 s per km) plus 45 s at every stop.

| Situation | `eta_seconds` |
| --- | --- |
| Unpaid or cancelled | null: nothing is being prepared or carried |
| Paid, no rider yet | kitchen time left (PLACED 840 s, ACCEPTED 720 s, READY 0, minus time already spent in the stage) + 180 s to find a rider + 90 s of stops + the direct ride |
| Rider assigned, READY | rider to restaurant to customer + both stops |
| PICKED_UP | rider to customer + the hand-off |
| Rider carries two orders | the rider's planned route up to this customer's door, so stops before theirs count (batching, below) |
| Assigned rider silent for 60 s | null: a stale point would mislead (`rider_online: false`) |
| Redis unreadable | null and `rider_online: null`: the order itself is still served |
| DELIVERED | 0, and `eta` is the delivery time |

## Support assistant (Day 4)

`POST /api/support/ask` with `{"order_id","question"}`, for the owning customer or an admin.

```mermaid
flowchart LR
  Q[question + order_id] --> A{owner or admin}
  A -->|no| E[403 or 404]
  A -->|yes| N[intent classifier<br/>Naive Bayes]
  N -->|no clear intent| U[422 question_not_understood]
  N -->|where| T1[tool get_order]
  N -->|why| T1
  T1 -->|why| T2[tool classify_delay]
  T1 -->|where| W[answer template<br/>filled from tool results]
  T2 --> W
  W --> O[answer + tool_calls + evidence]
```

- **Intent:** a small Naive Bayes model (equal priors, Laplace smoothing) trained at startup on
  example questions for *where is my order* and *why is it late*. A question whose words the
  model does not know returns 422 instead of a guess.
- **Tools:** `get_order` returns the same view as `GET /api/orders/{id}` (status, rider, ETA).
  `classify_delay` adds the delay category and its evidence. Both read PostgreSQL and Redis at
  the moment of the question, and the response lists every tool call with its result.
- **Never invented:** the answer is a fixed sentence per status or delay category with values
  from the tool results inserted. There is no free text generation, so the assistant cannot
  state a status the database does not have.
- **Ops:** `GET /api/ops/orders/{id}/delay` (one order) and `GET /api/ops/delays` (every open
  order past its promised time, counted by category) are admin only.

| Category | When |
| --- | --- |
| CLOSED | delivered or cancelled |
| PAYMENT_PENDING | no successful payment yet |
| AWAITING_RESTAURANT | paid, the restaurant has not accepted |
| PREPARATION | accepted, the kitchen is cooking |
| OFFER_TIMEOUT | READY, no rider, and at least one offer expired unanswered |
| AWAITING_RIDER | READY, no rider yet, no offer has expired |
| STALE_LOCATION | the assigned rider has not pinged for 60 s |
| AWAITING_PICKUP | a rider is assigned and heading to the restaurant |
| IN_TRANSIT | picked up and on the way; no specific cause is confirmed |

An order is **overdue** when it is still open after `promised_at` (20 minutes + 180 s per km,
fixed when the order is placed).

## Bonus features (Day 4)

### Surge-aware radius

Before each search, `match()` counts match tasks already due at the database clock (partial
index `match_due`). With 10 or more waiting, the search radius grows from 5 km to 10 km. Riders
are still ranked nearest first, so the wider radius only adds riders at the end of the list. Each
offer records `distance_km` and `surge`, and the rider's inbox shows both.

### Two orders on one route

A rider with capacity 2 can hold two accepted orders. `src/route.js` plans one route for both:

- **Stops:** a READY order adds its pickup, then its drop-off. A PICKED_UP order adds only its
  drop-off.
- **Search:** at every step the rider may go to the first remaining stop of any order, so a
  pickup always comes before its drop-off. For up to two orders the planner tries every legal
  sequence (6 for two READY orders) and keeps the shortest, pruning a branch as soon as it is no
  shorter than the best complete route. For more orders it takes the nearest allowed stop each
  time.
- **Who sees what:** `GET /api/riders/{id}/route` returns the whole plan with per-stop ETAs, to
  that rider only. A customer's ETA follows the plan up to their own door.

Dispatch itself is unchanged: it still offers each order to the nearest free rider. A rider who
just collected one order is usually nearest for the next order from the same restaurant, which
is how two orders end up on one bike.

### Rate limits

`src/limits.js`. One token bucket per route group and actor (per source IP for the public
fixture), kept in a Redis hash and updated by one Lua script. The script reads Redis `TIME`, so
API processes with different clocks agree, and runs atomically, so two processes can never both
spend the last token. Idle buckets expire after 2 minutes.

| Group | Limit | Per |
| --- | --- | --- |
| Location pings | 120 a minute, burst 120 (a 5 s cadence needs 12) | rider |
| Support questions | 60 a minute, burst 60 | actor |
| New tracking streams | 60 a minute, burst 30 | actor |
| Evaluation fixture | 300 a minute, burst 300 | source IP |

A refused request gets 429 `rate_limited` with `Retry-After`. If Redis cannot be reached the
request is let through (fail open): an outage of the limiter must not stop deliveries. Orders,
status changes, offers, accepts and the payment webhook are not limited, so a dispatch load test
is never throttled. `RATE_LIMITS=off` turns every limit off.

## Decisions and trade-offs

| Decision | Why | Cost |
| --- | --- | --- |
| Money as integer paise (`bigint`), rupees only at the API edge | No floating-point drift; decimals validated as text | Conversion at the boundary |
| Constraints and row locks decide ownership; Redis only ranks | Correct even if two workers see the same nearest rider | Each reservation is a short transaction |
| Transactional outbox (`dispatch_tasks`) instead of `queue.add` after commit | A crash between commit and enqueue cannot strand a READY order | A relay loop and a lease column |
| Deadlines compared with the database clock after taking locks | One clock decides "late"; a delayed job cannot make a late tap valid | Needs `clock_timestamp()`, not `now()` |
| Stateless HS256 JWTs, 24 h expiry; admin tokens only from a local script | No session store; no HTTP path can mint an admin | No revocation before expiry |
| JSON parsed whatever `Content-Type` says | A client that forgets the header still works | Less strict than a 415 |
| Unknown request fields dropped, not rejected | Tolerates extra client fields; nothing unknown is stored | Typos in optional fields are ignored silently |
| Missing `Idempotency-Key` returns 400; reusing a key for a different request returns 409 | 400 follows the IETF Idempotency-Key draft; 409 is what the evaluator's checks expect | The draft suggests 422 for key reuse |
| Two processes (API, worker) from one codebase | Dispatch never runs inside a request; each scales separately | Two services to deploy |
| Webhook verified over raw bytes, registered before the JSON parser | The HMAC covers exactly what the provider sent | One route with its own body parser |
| A replayed webhook answers 409, not 200 | The brief asks for replays to be rejected, and the checker expects 409 | A real provider retries non-2xx answers until it gives up |
| Signed events of other types answer 200 `handled:false` | A provider retries non-2xx forever; an unsupported type can never succeed | A misspelled `type` is acknowledged without effect |
| Repeating a transition is 409, not a silent 200 | One rule (the move must be legal now); a double tap cannot create two dispatch tasks | A client retry must treat "already READY" as done |
| Cancellation windows: customer until READY, restaurant until pickup | Food that is cooked or on the road is not wasted by a late cancel | No refund flow: the mock provider has none |
| GPS only in Redis, never in PostgreSQL | 200 pings/s cost no database writes; going offline is just a key expiring | No location history for audits |
| Freshness from server receipt time, not the phone's clock | A wrong phone clock cannot keep a rider "online" | Network delay counts against the rider |
| An offer holds a rider slot from the moment it is created | Capacity holds even if a rider accepts every offer they get | A rider who ignores an offer blocks that slot for up to 30 s |
| Accepting leaves the order READY (with `rider_id`) until PICKED_UP | Matches the brief's state machine; an assignment is separate from collecting the food | Clients read `rider_id` to show "rider assigned" |
| Riders poll `GET /riders/{id}/offers` instead of receiving a push | The brief's test hook; a missed push can never lose an offer | Up to one poll interval of extra latency |
| A rider who let an offer expire is skipped for that order for 60 s | Without it the nearest rider gets the same order straight back, and it bounces | If that rider is the only one nearby, the order waits longer |
| Nobody free: search again every second | A rider who frees a slot or comes online is found within a second; simple and bounded | One cheap query per waiting order per second; wake-ups on ping or delivery would scale better |
| Relay polls every 200 ms rather than LISTEN/NOTIFY | One statement, no long-lived listening connection; a full batch loops at once | Up to 200 ms added latency and a small constant query load |
| Plain read of "who looks free" before the locked reservation | In a busy city most nearby riders are full; one query skips them instead of one transaction each | A rider freed between the read and the lock waits for the next search; correctness is unaffected |
| Presence deadline = PostgreSQL time before the Redis read + TTL after it | Never later than the real expiry, so a silent rider is never offered an order or allowed to accept | Can cut a rider off a few milliseconds early |
| A fresh BullMQ job ID per publication; duplicates handled by `rev` | A failed job BullMQ still retains can never block a re-publication | A duplicate job may run; it returns `stale` |
| Riders count as online for 60 s after their last ping, even after a test run ends | The brief's rule; presence is per ping, not per session | Back-to-back simulator runs offer orders to riders nobody drives, and each such offer waits out its 30 s |
| Server-Sent Events, not WebSocket, for tracking | Updates only flow to the customer; plain HTTP, works through proxies, and the browser reconnects with `Last-Event-ID` by itself | The client cannot send on the same connection (it never needs to) |
| A notification only wakes a re-read; frames come from the database | A lost or duplicated Pub/Sub message can never show a wrong state | One small query per wake-up and per 5 s refresh for each open stream |
| ETA from straight-line distance at 20 km/h + 45 s per stop | Simple, explainable, testable; the same function serves the API, the stream and support | Ignores roads and traffic; a routing service would replace `km()` |
| ETA is null while the rider is silent | A frozen point would give a confident, wrong estimate | The customer sees "unknown" until the next ping |
| Support answers from a local classifier and templates, not an LLM | Grounded by construction: it can only repeat what the tools returned; no API key, deterministic tests | Two intents and fixed phrasing; an LLM could phrase answers from the same tool results later |
| Surge widens the radius to 10 km at a backlog of 10 | Waiting orders reach riders further out during a rush; nearest-first is kept | Longer rides for those riders |
| Batching plans the route but does not change who gets the offer | The brief asks for the nearest available rider; assignment rules stay one simple rule | No detour limit: a second order can make the first customer wait for an extra stop |
| Rate limits fail open when Redis is down | The limiter must never be the reason deliveries stop | No limits during a Redis outage |
| On Railway, the API and the worker share one container (`TOMATO_PROCESS=all`) | The Free plan allows 3 services; they stay two processes, supervised so that either one exiting restarts the container | They scale and restart together |
| Redis on Railway keeps nothing on disk | The Free plan has one disk, and PostgreSQL needs it; the outbox relay re-queues lost jobs and riders re-ping every 5 s | A Redis restart drops queued jobs for a few seconds and the rate-limit buckets |
| The fixture limit is generous (300 a minute per IP) | An evaluator's test suite creates actors for every case; `ENABLE_EVAL` is the real protection | Stops only a runaway script, not a determined one |

## Failure handling

| Failure | Behaviour |
| --- | --- |
| Invalid configuration at boot | Process exits with a message naming each bad variable (never its value) |
| Deadlock or serialization failure | `tx()` retries the whole transaction up to 4 times with jitter |
| PostgreSQL or Redis unreachable | 503 `service_unavailable` with `Retry-After`; `/ready` reports which one |
| Two requests with one Idempotency-Key | One 201, the rest 200 with the same order (tested with 16 in parallel) |
| SIGTERM during a deploy | Stops accepting, finishes in-flight requests, closes pools, exits |
| Forged, tampered or stale webhook | 401 before any parsing or database access |
| Replayed webhook or a second payment | 409; the payment is stored once (8 concurrent deliveries tested) |
| Failure halfway through a payment or transition | The whole transaction rolls back; the provider or client can retry (tested) |
| Crash right after READY commits | The match task committed with it; the relay claims it on its next pass, whether or not the API is still up |
| Redis down during a GPS ping | 503 `location_unavailable` with `Retry-After`; the next ping succeeds |
| Rider stops pinging | Presence key expires after 60 s; searches skip them; cleanup removes the point |
| Worker stopped or crashed | Tasks wait in PostgreSQL; `/ready` returns 503 (`worker: missing`) within 15 s and counts overdue tasks; a new worker resumes from the rows |
| Crash between claiming a task and running its job | The lease runs out 5 s after the task is due, and the relay claims the same revision again (tested) |
| Duplicate, retried or late job | Reads a different `rev` and returns `stale`; nothing changes (tested) |
| Job runs before its due time | Hands the task back; the relay re-queues it with the remaining delay (tested) |
| Nobody free within 5 km | The match task re-arms itself every second until a rider is free (tested) |
| Rider ignores an offer | It expires after 30 s by the database clock and the order goes to the next rider (tested, and in real time by `npm run deadlines`) |
| Rider taps late, or after going silent | 409 `offer_expired` or `rider_offline` (tested) |
| Restaurant cancels while the rider taps | Exactly one succeeds, in either order of arrival (tested both ways) |
| Two workers dispatch the same orders | Zero double assignments and no rider over capacity (60 orders, two workers, tested) |
| A tracking client disconnects | The server unsubscribes it at once; on reconnect `Last-Event-ID` replays every missed status change (tested) |
| A tracking client reads too slowly | Frames wait for `drain`; a client stalled for 30 s is dropped (tested) |
| A Pub/Sub message is lost | The 5-second refresh re-reads the order, so the client is at most 5 s behind |
| Redis down while tracking or answering support | The order view is still served with `rider_online: null` and no ETA |
| The rider's route changes (second order picked up) | The next refresh sends a `location` frame with the shorter ETA, even if the rider did not move (tested) |
| A support question with no clear intent | 422 `question_not_understood`; the assistant never guesses (tested) |
| A client exceeds a rate limit | 429 `rate_limited` with `Retry-After`; other actors' buckets are unaffected (tested) |
| Many orders waiting at once (burst) | Surge radius; orders wait for a free slot and are all delivered (300-order burst measured) |
