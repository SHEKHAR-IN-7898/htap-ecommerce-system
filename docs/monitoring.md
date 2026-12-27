# HTAP monitoring

The Express API exports Prometheus metrics at [GET /metrics](http://localhost:4000/metrics).
Prometheus scrapes every 15 seconds. Grafana loads the HTAP dashboard and its
Prometheus data source automatically. The stack is optional and uses separate
volumes from the application databases.

## Start locally

1. Follow the [database setup](../README.md#running-locally) and use Node.js 24.
   After pulling this change, run `npm --prefix backend ci` and restart the API
   with `npm --prefix backend run dev`. Leave it running on the host.
2. Set `GRAFANA_ADMIN_PASSWORD` to a unique password in the untracked root
   `.env` file before first startup. Grafana stores the initial admin login in
   its volume. Changing the variable later does not reset that login.
3. Start the monitoring services from another terminal in the repository root.

```powershell
docker compose -f compose.monitoring.yml up -d
docker compose -f compose.monitoring.yml ps
```

4. Open [Prometheus targets](http://localhost:9090/targets) and confirm
   `htap-api` is UP. Sign in to the [Grafana dashboard](http://localhost:3000/d/htap-overview)
   as `admin`. The dashboard shows API traffic. The standalone benchmark talks
   directly to the databases and does not populate these histograms.
5. After the first scrape, request [a product](http://localhost:4000/api/products/1)
   and [the overview](http://localhost:4000/api/analytics/overview) several times.
   Allow two scrapes for rate charts. A blank latency chart can mean no successful
   queries occurred during the last five minutes.

If the API port changes, edit the target in [prometheus.yml](../monitoring/prometheus.yml)
and restart Prometheus. Docker must be able to reach the host API via
`host.docker.internal`. Both monitoring UIs bind to loopback. The API's
`/metrics` route is unauthenticated. Keep it on a private network or block
external access at the reverse proxy. Metrics use a fixed set of operation
names and never include SQL text, product IDs or customer data.

Stop only monitoring with `docker compose -f compose.monitoring.yml down`.
The named volumes retain metrics and Grafana settings.

## Worker heartbeats

For an independent scheduler probe, start the [Docker worker](../cdc/README.md#docker-worker)
first. Set `GRAFANA_ADMIN_PASSWORD` as above, then enable the overlay in the same
repository. The overlay joins Prometheus to the worker's metrics network and
installs a scrape target. The standard monitoring stack has no worker target
and produces no missing-worker alerts for host-only users.

```powershell
docker compose --profile worker up -d --build
docker compose -f compose.monitoring.yml -f compose.worker-monitoring.yml up -d
```

Check [targets](http://localhost:9090/targets) for `htap-worker`. The
[dashboard](http://localhost:3000/d/htap-overview) shows worker reachability,
heartbeat age, last successful check and observed restarts. The API is a separate
scrape target. The worker checks continue when the host API is down.

| Signal | Meaning |
|---|---|
| `up{job="htap-worker"}` | Prometheus can reach the supervisor's internal port 9101. No host port is published. |
| `htap_worker_heartbeat_timestamp_seconds` | Unix time of the last scheduler heartbeat. It arrives every five seconds even during retries and idle intervals. |
| `htap_worker_last_success_timestamp_seconds` | Unix time of the last successful attempt, including a no-op. Zero until the first success since startup. |
| `htap_worker_attempts_total` and `htap_worker_failures_total` | Completed attempts and failures since startup. A busy lock counts only as an attempt. |
| `htap_worker_start_time_seconds` | Supervisor start time. Prometheus may miss multiple restarts between scrapes. |

The internal `/health` endpoint returns 503 before the first heartbeat and when
it is at least 15 seconds old. The supervisor continues serving `/metrics` while
the scheduler is stale. `HTAPWorkerDown` fires when the target is unreachable,
the metric is missing, or the heartbeat is stale for 15 consecutive seconds.
`HTAPWorkerRestartLoop` warns after three observed restarts in ten minutes.
A healthy heartbeat does not guarantee data freshness. Check sync lag and
failures separately. Stopping a monitored worker intentionally also triggers
the outage rule.

Stop monitoring before removing the worker network. Neither command removes
database volumes.

```powershell
docker compose -f compose.monitoring.yml -f compose.worker-monitoring.yml down
docker compose --profile worker down
```

## What the sync metrics mean

Apply the [sync migrations](../cdc/README.md) before starting an upgraded API.
The API needs SELECT on both `htap_sync_state` and `htap_sync_changes`.
A missing queue makes the probe unavailable. Run `npm --prefix cdc run sync`
to publish the baseline. Start the [optional scheduler](../cdc/README.md#scheduled-sync) separately from monitoring.

| Metric | Interpretation |
|---|---|
| `htap_sync_probe_up` | 0 when the checkpoint cannot be read. Other sync values then become unknown. |
| `htap_sync_has_snapshot` | 1 after a copy passes row-count and revenue checks. Until then, lag and age are unknown. |
| `htap_sync_lag_seconds` | Age of the oldest visible queued change. Zero when the queue is empty, unknown until the first verified sync. |
| `htap_sync_snapshot_age_seconds` | Time since the source capture began, even if no orders arrived. |
| `htap_sync_failed` | 1 when the most recent attempt failed and could persist its status. |
| `htap_sync_running_seconds` | Elapsed time for an active or interrupted sync. Zero otherwise. |

PostgreSQL timestamps each change inside the writing transaction. The queue
includes edits, backdated inserts, item deletions and category changes. This
metric includes time spent in the writing transaction once it commits. It
cannot detect changes made directly in ClickHouse or writes that bypass
PostgreSQL triggers. A no-op run leaves snapshot age unchanged. Adjust the
staleness alert for periods without source writes. An interrupted process can
leave a running marker. Check the worker before retrying.

## Queries and connections

- `htap_query_duration_seconds` measures API database calls including client
  wait, transfer and decoding. PostgreSQL timing includes pool acquisition.
  The histogram separates database, operation and outcome. A shared ClickHouse
  request counts once. Readiness probes and metrics scrapes are excluded.
- `htap_pg_pool_active`, `htap_pg_pool_idle`, `htap_pg_pool_open`,
  `htap_pg_pool_max` and `htap_pg_pool_waiting` describe one API process.
  A separate observer reserves up to one additional PostgreSQL connection per process.
  Short queue spikes can fall between scrapes.

## Alerts and checks

Open [Prometheus alerts](http://localhost:9090/alerts). The
[rules](../monitoring/alerts.yml) detect scrape and checkpoint outages, a
missing or failed snapshot, a run over 15 minutes, lag over five minutes,
snapshot age over one day, sustained pool pressure, and P95 above 500 ms with
at least 20 successful calls in five minutes. Adjust thresholds and hold times
to match the sync schedule and traffic. External delivery of
Prometheus rules requires Alertmanager. The scheduler also supports an
independent JSON webhook for failed cycles and recovery. Prometheus may observe
an individual failed attempt before the scheduler has exhausted retries.

The [monitoring workflow](../.github/workflows/monitoring.yml) tests rule timing,
loads a disposable fixture, forces a failed sync, verifies recovery and checks
the provisioned dashboard queries against Prometheus.
