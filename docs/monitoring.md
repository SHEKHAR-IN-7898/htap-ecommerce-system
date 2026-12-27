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

## What the sync metrics mean

New database volumes install [005_sync_state.sql](../database/postgres/005_sync_state.sql).
For existing databases apply that file once with a schema owner, or let the
next sync create the table if its account can create tables. The sync account
needs SELECT, INSERT and UPDATE on the checkpoint. The API needs SELECT on
the checkpoint and orders. One checkpoint tracks one target per source database.

To establish a baseline, use `npm --prefix cdc ci` and run `npm --prefix cdc run sync`
**only when it is safe to replace the ClickHouse fact table**. The existing
sync truncates the destination before copying. A failed copy can leave the table
empty or incomplete. A previous checkpoint does not guarantee current contents.
The monitoring stack never starts a sync or schedules new ones.

| Metric | Interpretation |
|---|---|
| `htap_sync_probe_up` | 0 when the checkpoint cannot be read. Other sync values then become unknown. |
| `htap_sync_has_snapshot` | 1 after a copy passes row-count and revenue checks. Until then, lag and age are unknown. |
| `htap_sync_lag_seconds` | Age of the oldest order created after the last verified snapshot started. Zero when no newer orders exist. |
| `htap_sync_snapshot_age_seconds` | Time since the source capture began, even if no orders arrived. |
| `htap_sync_failed` | 1 when the most recent attempt failed and could persist its status. |
| `htap_sync_running_seconds` | Elapsed time for an active or interrupted sync. Zero otherwise. |

PostgreSQL supplies the clock. An indexed lookup uses `orders.created_at`.
This estimates pending inserts. It cannot detect backdated inserts, delayed
commits with earlier timestamps, updates, deletes or changes made directly
in ClickHouse. It does not measure WAL replication delay. A session advisory
lock rejects overlapping sync runs. On a crash, a running marker can persist
until the next attempt. Check that the worker has exited before restarting.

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
to match the sync schedule and traffic. Rules are evaluated locally. External
notifications require a separately configured Alertmanager.

The [monitoring workflow](../.github/workflows/monitoring.yml) tests rule timing,
loads a disposable fixture, forces a failed sync, verifies recovery and checks
the provisioned dashboard queries against Prometheus.
