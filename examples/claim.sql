-- One short auto-committed statement. Only publish AFTER it commits.
WITH batch AS (
  SELECT order_id FROM dispatch_tasks
  WHERE lease_until <= statement_timestamp()
  ORDER BY lease_until, due_at, order_id
  LIMIT 100 FOR UPDATE SKIP LOCKED
)
UPDATE dispatch_tasks AS t
SET lease_until = greatest(clock_timestamp(), t.due_at) + interval '5 seconds'
FROM batch WHERE t.order_id=batch.order_id
RETURNING t.*, greatest(0, ceil(1000 * extract(epoch FROM
  (t.due_at - clock_timestamp()))))::integer AS delay_ms;
