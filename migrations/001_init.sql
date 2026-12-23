-- 001_init: the complete data model. Applied once by `npm run migrate`.
-- PostgreSQL is the source of truth for WHO OWNS WHAT. Redis only answers "who is nearby?".

-- Every identity. Riders, restaurants and customers carry a default location.
CREATE TABLE actors (
  id uuid PRIMARY KEY,                       -- generated with randomUUID() in Node
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  -- Redis GEO cannot index latitudes beyond +-85.05112878 (Web Mercator limit).
  lat double precision NOT NULL CHECK (lat BETWEEN -85.05112878 AND 85.05112878),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180)
);

-- One profile per rider. Locking this row serialises competition for the rider's slots.
-- UNIQUE (id, capacity) exists so offers can reference the pair with a composite foreign key.
CREATE TABLE riders (
  id uuid PRIMARY KEY REFERENCES actors(id),
  capacity smallint NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  UNIQUE (id, capacity)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors(id),
  restaurant_id uuid NOT NULL REFERENCES actors(id),
  idem_key text NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 200),
  fingerprint text NOT NULL,                 -- sha256 of the normalized request
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_paise bigint NOT NULL CHECK (total_paise BETWEEN 1 AND 999999999999),  -- money as integers
  -- Pickup and drop-off are frozen at placement time.
  pickup_lat double precision NOT NULL CHECK (pickup_lat BETWEEN -85.05112878 AND 85.05112878),
  pickup_lng double precision NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  drop_lat double precision NOT NULL CHECK (drop_lat BETWEEN -85.05112878 AND 85.05112878),
  drop_lng double precision NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status_at timestamptz NOT NULL DEFAULT clock_timestamp(),  -- when the current status began
  paid_at timestamptz,
  promised_at timestamptz NOT NULL,          -- saved once, so "late" has a stable meaning
  -- Idempotency: one order per (customer, key). The INSERT ... ON CONFLICT relies on this.
  UNIQUE (customer_id, idem_key),
  -- Payment gate in the database itself: only PLACED or CANCELLED orders may be unpaid.
  CHECK (status IN ('PLACED','CANCELLED') OR paid_at IS NOT NULL)
);

-- One row per provider event ID (replay protection) and one successful payment per order.
CREATE TABLE payments (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  paid_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- A delivery invitation. The reserved slot is part of the offer, so no counter can drift.
CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL,
  rider_capacity smallint NOT NULL,          -- copied from the locked rider row
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND rider_capacity),  -- rejects slot 3 of 2
  state text NOT NULL DEFAULT 'OPEN'
    CHECK (state IN ('OPEN','ACCEPTED','FINISHED','EXPIRED','CANCELLED')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  -- The pair must match the real rider row, so a fabricated capacity of 3 is rejected.
  FOREIGN KEY (rider_id, rider_capacity) REFERENCES riders(id, capacity),
  CHECK (expires_at > created_at),
  CHECK (accepted_at IS NULL OR accepted_at < expires_at),
  CHECK (state NOT IN ('ACCEPTED','FINISHED') OR accepted_at IS NOT NULL),
  UNIQUE (order_id, id)                      -- target of dispatch_tasks' composite foreign key
);
-- Partial unique indexes only check rows matching WHERE. OPEN and ACCEPTED both hold a slot.
CREATE UNIQUE INDEX one_live_order ON offers(order_id)        -- never two live offers per order
  WHERE state IN ('OPEN','ACCEPTED');
CREATE UNIQUE INDEX one_live_slot ON offers(rider_id, slot)   -- never two orders in one slot
  WHERE state IN ('OPEN','ACCEPTED');
CREATE UNIQUE INDEX one_winner ON offers(order_id)            -- an order is accepted at most once
  WHERE accepted_at IS NOT NULL;
CREATE INDEX offer_history ON offers(order_id, rider_id, expires_at DESC);
CREATE INDEX offer_inbox ON offers(rider_id, expires_at) WHERE state = 'OPEN';

-- Transactional outbox: the single NEXT action for an order (find a rider, or expire an offer).
-- Written in the same transaction as the business change; a relay copies it into BullMQ.
-- Every replacement gets a fresh rev, which makes jobs carrying an old rev harmless.
CREATE TABLE dispatch_tasks (
  order_id uuid PRIMARY KEY REFERENCES orders(id),
  rev uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('match','expire')),
  offer_id uuid,
  due_at timestamptz NOT NULL,
  lease_until timestamptz NOT NULL DEFAULT '-infinity',  -- relay claim window
  CHECK ((kind = 'match' AND offer_id IS NULL) OR
         (kind = 'expire' AND offer_id IS NOT NULL)),
  FOREIGN KEY (order_id, offer_id) REFERENCES offers(order_id, id)
);
CREATE INDEX lease_due ON dispatch_tasks(lease_until);

-- Durable order history for SSE replay (Last-Event-ID) and auditing. GPS pings are NOT stored.
CREATE TABLE events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  kind text NOT NULL CHECK (kind IN ('status','payment','offered','expired','assignment')),
  status text NOT NULL,                      -- order status when the event happened
  rider_id uuid REFERENCES riders(id),
  happened_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX events_replay ON events(order_id, seq);
