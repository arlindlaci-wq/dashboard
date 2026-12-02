#!/usr/bin/env bash
# Build and (re)start the dashboard with Podman, for servers without Docker.
# Usage:  ./podman-deploy.sh            (port from PORT in .env, default 8080)
set -euo pipefail
cd "$(dirname "$0")"

[ -f .env ] || { echo "No .env file. Run: cp .env.example .env  and fill it in."; exit 1; }
PORT=$(grep -E '^PORT=' .env | tail -1 | cut -d= -f2 | tr -d '[:space:]')
PORT=${PORT:-8080}
NAME=dashboard

if ss -ltn | grep -q ":${PORT} " && ! podman ps --format '{{.Names}}' | grep -qx "$NAME"; then
  echo "Port $PORT is already used by something else. Set another PORT in .env."; exit 1
fi

git pull --ff-only || echo "(git pull skipped)"
podman build -t localhost/$NAME:latest .
podman rm -f $NAME >/dev/null 2>&1 || true
podman run -d --name $NAME --restart=always --env-file .env -p "${PORT}:8000" localhost/$NAME:latest
podman image prune -f >/dev/null 2>&1 || true

sleep 2
if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null; then
  echo "Dashboard is running: http://$(hostname -I | awk '{print $1}'):${PORT}/heat"
else
  echo "Started, but the health check failed. Logs:"; podman logs --tail 30 $NAME
fi
