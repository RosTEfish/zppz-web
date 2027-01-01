#!/usr/bin/env bash
set -Eeuo pipefail

: "${ZPPZ_APP_PORT:?ZPPZ_APP_PORT is required}"
: "${ZPPZ_WEB_CONCURRENCY:?ZPPZ_WEB_CONCURRENCY is required}"
# deploy_remote.sh writes the Bun runtime into the web unit.
BACKEND_RUNTIME="${BACKEND_RUNTIME:-bun}"
if [ "$BACKEND_RUNTIME" != "bun" ]; then
  echo "BACKEND_RUNTIME must be bun." >&2
  exit 1
fi
bun_bin="${ZPPZ_BUN_BIN:-bun}"

# ser1 has about 1.6G RAM. One submission worker is the production count.
worker_pid=""
webhook_worker_pid=""
web_pid=""

stop_children() {
  trap - TERM INT
  if [ -n "$web_pid" ]; then
    kill -TERM "$web_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$worker_pid" ]; then
    kill -TERM "$worker_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$webhook_worker_pid" ]; then
    kill -TERM "$webhook_worker_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$web_pid" ]; then
    wait "$web_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$worker_pid" ]; then
    wait "$worker_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$webhook_worker_pid" ]; then
    wait "$webhook_worker_pid" >/dev/null 2>&1 || true
  fi
}

start_submission_worker() {
  if command -v ionice >/dev/null 2>&1; then
    nice -n 10 ionice -c 2 -n 7 "$bun_bin" src/workers/submissionWorker.ts &
  else
    nice -n 10 "$bun_bin" src/workers/submissionWorker.ts &
  fi
}

trap 'stop_children; exit 143' TERM INT

SUBMISSION_WORKER_CLEANUP=1 start_submission_worker
worker_pid=$!

"$bun_bin" src/workers/webhookWorker.ts &
webhook_worker_pid=$!
HOST=127.0.0.1 PORT="$ZPPZ_APP_PORT" "$bun_bin" src/server.ts &
web_pid=$!

# Any process exiting is unhealthy. Stop its siblings and let systemd restart
# the complete cgroup so a dead Worker can never go unnoticed.
set +e
wait -n "$worker_pid" "$webhook_worker_pid" "$web_pid"
status=$?
set -e
stop_children
exit "$status"
