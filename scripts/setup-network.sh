#!/usr/bin/env bash
# Creates the two external networks the compose project uses:
#  - tonkasource-db:   the existing Postgres container is attached to it (not restarted)
#  - tonkasource-apps: traefik and each hosted app's web container
# Idempotent. Usage: scripts/setup-network.sh [postgres-container-name]
set -euo pipefail
NET=tonkasource-db
PG=${1:-postgres}

docker inspect "$PG" >/dev/null 2>&1 || { echo "container '$PG' not found" >&2; exit 1; }

if ! docker network inspect "$NET" >/dev/null 2>&1; then
  docker network create "$NET" >/dev/null
  echo "created network $NET"
fi

if ! docker network inspect tonkasource-apps >/dev/null 2>&1; then
  docker network create tonkasource-apps >/dev/null
  echo "created network tonkasource-apps"
fi

if docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$PG" | tr ' ' '\n' | grep -qx "$NET"; then
  echo "$PG is already on $NET"
else
  docker network connect "$NET" "$PG"
  echo "connected $PG to $NET (reachable as $PG:5432 from the agents container)"
fi
