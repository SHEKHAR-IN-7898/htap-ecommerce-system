#!/usr/bin/env bash
# Disrupts only the disposable worker in the CI job.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_JOB:-}" == worker ]]
id=$(docker compose --profile worker ps -q sync-worker)
[[ -n "$id" ]]

wait_for() {
  local checks=$1
  shift
  for ((n=0; n<checks; n++)); do
    if "$@"; then return 0; fi
    sleep 2
  done
  echo "Timed out waiting for $*" >&2
  return 1
}

query_matches() {
  curl -fsSG http://127.0.0.1:9090/api/v1/query --data-urlencode "query=$1" |
    jq -e '.data.result | length > 0' >/dev/null
}

ready() {
  [[ $(docker inspect -f '{{.RestartCount}}' "$id") -ge "$1" ]] &&
  [[ $(docker inspect -f '{{.State.Health.Status}}' "$id") == healthy ]] &&
  docker exec "$id" node -e "fetch('http://127.0.0.1:9101/metrics').then(r=>r.text()).then(s=>process.exit(/^htap_worker_last_success_timestamp_seconds [1-9]/m.test(s)?0:1))"
}

signal_scheduler() {
  local pid
  pid=$(docker logs "$id" 2>/dev/null | awk '/^Scheduler PID [0-9]+$/ {pid=$3} END {print pid}')
  [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]]
  docker exec "$id" node -e "process.kill($pid, '$1')"
}

wait_for 60 ready 0
wait_for 20 query_matches 'time() - htap_worker_heartbeat_timestamp_seconds{job="htap-worker"} < 15'
echo "Worker published a snapshot and Prometheus received the heartbeat"
signal_scheduler SIGKILL
wait_for 30 ready 1
echo "Scheduler crash recovered"
signal_scheduler SIGSTOP
wait_for 24 query_matches 'ALERTS{alertname="HTAPWorkerDown",alertstate="firing"}'
wait_for 35 ready 2
wait_for 20 query_matches 'time() - htap_worker_heartbeat_timestamp_seconds{job="htap-worker"} < 15'
docker logs "$id" 2>&1 | grep 'Scheduler heartbeat missing'
echo "Watchdog restarted a frozen scheduler and heartbeats resumed"
