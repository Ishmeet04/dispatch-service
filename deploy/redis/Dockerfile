# Redis for a host that gives the project a single disk, which PostgreSQL uses (Railway's
# Free plan). No persistence, by design: dispatch tasks live in PostgreSQL and the outbox relay
# re-queues any job Redis loses, presence keys expire anyway, riders re-ping every 5 s and the
# worker rewrites its heartbeat. noeviction is what BullMQ requires. REDIS_PASSWORD is required.
FROM redis:8-alpine
CMD ["sh", "-c", "[ -n \"$REDIS_PASSWORD\" ] || { echo 'REDIS_PASSWORD is required' >&2; exit 1; }; exec redis-server --requirepass \"$REDIS_PASSWORD\" --save '' --appendonly no --maxmemory-policy noeviction"]
