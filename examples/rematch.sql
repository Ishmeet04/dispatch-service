-- After the corresponding offer was marked EXPIRED.
UPDATE dispatch_tasks
SET rev=gen_random_uuid(), kind='match', offer_id=NULL,
    due_at=clock_timestamp(), lease_until='-infinity'
WHERE order_id=$1 AND rev=$2 AND kind='expire' AND offer_id=$3
RETURNING rev;
