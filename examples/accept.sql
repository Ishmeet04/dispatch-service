-- Lock order, task, rider and offer first. $1 order, $2 rider, $3 offer, $4 GPS deadline.
WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS ts)
UPDATE offers f SET state='ACCEPTED', accepted_at=instant.ts
FROM orders o, instant
WHERE o.id=$1 AND o.status='READY' AND f.order_id=o.id
  AND f.rider_id=$2 AND f.id=$3 AND f.state='OPEN'
  AND instant.ts < f.expires_at AND instant.ts < $4::timestamptz
RETURNING f.*;
