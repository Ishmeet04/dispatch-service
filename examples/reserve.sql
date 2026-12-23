-- Run after locking the order, current task and rider on the SAME client.
-- $1 order ID, $2 rider ID, $3 conservative GPS deadline (timestamptz).
WITH free AS (
  SELECT r.id, r.capacity, s.n
  FROM riders r CROSS JOIN LATERAL generate_series(1,r.capacity) AS s(n)
  WHERE r.id=$2 AND NOT EXISTS (
    SELECT 1 FROM offers f WHERE f.rider_id=r.id AND f.slot=s.n
      AND f.state IN ('OPEN','ACCEPTED')
  )
  ORDER BY s.n LIMIT 1
), instant AS MATERIALIZED (SELECT clock_timestamp() AS ts)
INSERT INTO offers(order_id,rider_id,rider_capacity,slot,created_at,expires_at)
SELECT o.id, free.id, free.capacity, free.n, ts, ts + interval '30 seconds'
FROM orders o CROSS JOIN free CROSS JOIN instant
WHERE o.id=$1 AND o.status='READY' AND ts < $3::timestamptz
  AND NOT EXISTS (
    SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.rider_id=free.id
      AND f.state='EXPIRED' AND f.expires_at > ts - interval '60 seconds'
  )
ON CONFLICT DO NOTHING RETURNING *;
