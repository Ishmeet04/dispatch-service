#!/bin/sh
# Container entry point (Dockerfile CMD). Hosts such as Railway run every service from the
# same image, so one variable picks the process:
#   TOMATO_PROCESS=server   the HTTP API (default)
#   TOMATO_PROCESS=worker   the outbox relay + dispatch worker
#   TOMATO_PROCESS=all      both, as two processes in this one container (src/all.js), for
#                           hosts with a service limit such as Railway's Free plan
# Pending migrations are applied first. The runner holds an advisory lock, so the API and the
# worker starting together apply each file once; afterwards it is a quick no-op.
set -e
process="${TOMATO_PROCESS:-server}"
case "$process" in
  server|worker|all) ;;
  *) echo "TOMATO_PROCESS must be server, worker or all, got: $process" >&2; exit 2 ;;
esac
node scripts/migrate.mjs
exec node "src/$process.js"
