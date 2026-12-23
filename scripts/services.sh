#!/usr/bin/env bash
# Run the two local data services WITHOUT Docker (macOS or Linux).
# It exposes exactly the endpoints compose.yaml exposes, so .env.example works unchanged:
#   PostgreSQL 17  127.0.0.1:55432  user tomato / password local_demo / database tomato
#   Redis          127.0.0.1:56379  appendonly yes, maxmemory-policy noeviction
# Data lives in $TOMATO_DATA_DIR (default ~/.tomato-live), outside the repository.
#
# Usage: npm run services -- start | stop | status
set -euo pipefail

DATA="${TOMATO_DATA_DIR:-$HOME/.tomato-live}"
PG_PORT=55432
REDIS_PORT=56379
export PGPASSWORD=local_demo

pg_bin() {
  if [ -n "${PG_BIN:-}" ]; then echo "$PG_BIN"; return; fi
  for d in /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin \
           /Library/PostgreSQL/17/bin /Applications/Postgres.app/Contents/Versions/17/bin \
           /usr/lib/postgresql/17/bin; do
    if [ -x "$d/pg_ctl" ]; then echo "$d"; return; fi
  done
  echo "PostgreSQL 17 binaries not found. Install postgresql@17 or set PG_BIN." >&2
  exit 1
}

start_postgres() {
  local bin; bin="$(pg_bin)"
  mkdir -p "$DATA/run"
  if [ ! -s "$DATA/pg/PG_VERSION" ]; then
    local pwfile; pwfile="$(mktemp)"
    printf 'local_demo\n' > "$pwfile"
    "$bin/initdb" -D "$DATA/pg" -U tomato --pwfile="$pwfile" --auth=scram-sha-256 \
      --encoding=UTF8 --locale=C >/dev/null
    rm -f "$pwfile"
  fi
  if "$bin/pg_ctl" -D "$DATA/pg" status >/dev/null 2>&1; then
    echo "PostgreSQL already running on $PG_PORT"
  else
    "$bin/pg_ctl" -D "$DATA/pg" -l "$DATA/postgres.log" -w \
      -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -k $DATA/run" start >/dev/null
    echo "PostgreSQL started on 127.0.0.1:$PG_PORT"
  fi
  if ! "$bin/psql" -h 127.0.0.1 -p "$PG_PORT" -U tomato -d postgres -tAc \
       "SELECT 1 FROM pg_database WHERE datname='tomato'" | grep -q 1; then
    "$bin/createdb" -h 127.0.0.1 -p "$PG_PORT" -U tomato tomato
    echo "Created database tomato"
  fi
}

start_redis() {
  mkdir -p "$DATA/redis" "$DATA/run"
  if redis-cli -p "$REDIS_PORT" ping >/dev/null 2>&1; then
    echo "Redis already running on $REDIS_PORT"
    return
  fi
  redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --dir "$DATA/redis" \
    --appendonly yes --maxmemory-policy noeviction --daemonize yes \
    --pidfile "$DATA/run/redis.pid" --logfile "$DATA/redis.log"
  for _ in $(seq 1 50); do
    redis-cli -p "$REDIS_PORT" ping >/dev/null 2>&1 && break
    sleep 0.1
  done
  echo "Redis started on 127.0.0.1:$REDIS_PORT"
}

stop_all() {
  local bin; bin="$(pg_bin)"
  if "$bin/pg_ctl" -D "$DATA/pg" status >/dev/null 2>&1; then
    "$bin/pg_ctl" -D "$DATA/pg" -m fast stop >/dev/null && echo "PostgreSQL stopped"
  fi
  if redis-cli -p "$REDIS_PORT" ping >/dev/null 2>&1; then
    redis-cli -p "$REDIS_PORT" shutdown >/dev/null 2>&1 || true
    echo "Redis stopped"
  fi
}

status() {
  local bin; bin="$(pg_bin)"
  "$bin/pg_isready" -h 127.0.0.1 -p "$PG_PORT" || true
  printf 'Redis 127.0.0.1:%s - ' "$REDIS_PORT"
  redis-cli -p "$REDIS_PORT" ping 2>/dev/null || echo "not running"
}

case "${1:-status}" in
  start) start_postgres; start_redis ;;
  stop) stop_all ;;
  status) status ;;
  *) echo "Usage: $0 start|stop|status" >&2; exit 2 ;;
esac
