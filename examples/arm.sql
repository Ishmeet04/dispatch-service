-- After a reservation. $1 order ID, $2 original task revision, $3 new offer ID.
-- Roll back the whole transaction if this unexpectedly returns zero rows.
UPDATE dispatch_tasks t
SET rev=gen_random_uuid(), kind='expire', offer_id=f.id,
    due_at=f.expires_at, lease_until='-infinity'
FROM offers f
WHERE t.order_id=$1 AND t.rev=$2 AND t.kind='match'
  AND f.order_id=t.order_id AND f.id=$3 AND f.state='OPEN'
RETURNING t.rev;
