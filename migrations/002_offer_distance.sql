-- 002: what dispatch knew when it made each offer (bonus: surge-aware assignment).
--   distance_km  straight-line distance from the rider to the pickup, from the GEO search
--   surge        true when the radius was widened because 10 or more orders were waiting
-- Older offers keep a NULL distance and surge = false. Adding a column with a constant
-- default only changes the catalog in PostgreSQL 11+, so this does not rewrite the table.
ALTER TABLE offers
  ADD COLUMN distance_km double precision CHECK (distance_km >= 0),
  ADD COLUMN surge boolean NOT NULL DEFAULT false;

-- The backlog count runs before every match: "match tasks due now". Partial index, so the
-- count reads only match tasks, in due order.
CREATE INDEX match_due ON dispatch_tasks(due_at) WHERE kind = 'match';
