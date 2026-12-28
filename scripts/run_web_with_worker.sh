#!/usr/bin/env bash
set -Eeuo pipefail

: "${ZPPZ_APP_PORT:?ZPPZ_APP_PORT is required}"
: "${ZPPZ_WEB_CONCURRENCY:?ZPPZ_WEB_CONCURRENCY is required}"
# deploy_remote.sh writes the runtime into the web unit. The default is Python.
BACKEND_RUNTIME="${BACKEND_RUNTIME:-python}"
if [ "$BACKEND_RUNTIME" = "python" ]; then
  : "${ZPPZ_PYTHON_BIN:?ZPPZ_PYTHON_BIN is required}"
elif [ "$BACKEND_RUNTIME" = "bun" ]; then
  bun_bin="${ZPPZ_BUN_BIN:-bun}"
else
  echo "BACKEND_RUNTIME must be python or bun." >&2
  exit 1
fi

# ser1 has about 1.6G RAM. One submission worker is the production count
# (a second app.worker costs about 100M). webhook_worker stays as-is.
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
  if [ "$BACKEND_RUNTIME" = "bun" ]; then
    if command -v ionice >/dev/null 2>&1; then
      nice -n 10 ionice -c 2 -n 7 "$bun_bin" src/workers/submissionWorker.ts &
    else
      nice -n 10 "$bun_bin" src/workers/submissionWorker.ts &
    fi
    return
  fi
  if command -v ionice >/dev/null 2>&1; then
    nice -n 10 ionice -c 2 -n 7 "$ZPPZ_PYTHON_BIN" -m app.worker &
  else
    nice -n 10 "$ZPPZ_PYTHON_BIN" -m app.worker &
  fi
}

trap 'stop_children; exit 143' TERM INT

SUBMISSION_WORKER_CLEANUP=1 start_submission_worker
worker_pid=$!

if [ "$BACKEND_RUNTIME" = "bun" ]; then
  "$bun_bin" src/workers/webhookWorker.ts &
  webhook_worker_pid=$!
  HOST=127.0.0.1 PORT="$ZPPZ_APP_PORT" "$bun_bin" src/server.ts &
  web_pid=$!
else
  "$ZPPZ_PYTHON_BIN" -m app.webhook_worker &
  webhook_worker_pid=$!

  "$ZPPZ_PYTHON_BIN" -m uvicorn app.main:app \
    --host 127.0.0.1 \
    --port "$ZPPZ_APP_PORT" \
    --workers "$ZPPZ_WEB_CONCURRENCY" \
    --no-proxy-headers &
  web_pid=$!
fi

# Any process exiting is unhealthy. Stop its siblings and let systemd restart
# the complete cgroup so a dead Worker can never go unnoticed.
set +e
wait -n "$worker_pid" "$webhook_worker_pid" "$web_pid"
status=$?
set -e
stop_children
exit "$status"
