# HTAP E-Commerce System

A full-stack Hybrid Transactional/Analytical Processing (HTAP) system for serving transactional (OLTP) and analytical (OLAP) workloads from the same e-commerce dataset.

The implementation uses PostgreSQL for transactional operations and ClickHouse for analytical workloads, with incremental synchronization and atomic snapshot publication.

## Architecture

```
                         React + Vite
                              |
                              v
                    Node.js + Express API
                       /              \
                      v                v
               PostgreSQL          ClickHouse
                  OLTP                 OLAP
                    \                ^
                     \              /
                      \-- Incremental Sync
```

### Components

- **Frontend:** React + Vite
- **Backend:** Node.js + Express + TypeScript
- **OLTP database:** PostgreSQL
- **OLAP database:** ClickHouse
- **Synchronization:** PostgreSQL change triggers and atomic ClickHouse table exchange
- **Orchestration:** Docker Compose
- **Benchmarking:** TypeScript/Node.js workload runners

> The [sync worker](cdc/README.md) runs on demand or on a configurable schedule. Concurrent changes stay queued for the next cycle.

## Project objectives

1. Serve point/transaction queries with low latency.
2. Execute analytical workloads on a column-oriented OLAP engine.
3. Run OLTP and OLAP workloads concurrently.
4. Measure P50, P95 and P99 latency rather than relying on theoretical claims.
5. Validate row-count and revenue consistency between PostgreSQL and ClickHouse.
6. Provide reproducible benchmark evidence for the academic project report.

## Dataset

The benchmark dataset currently contains:

| Dataset | Size |
|---|---:|
| PostgreSQL orders | 500,000 |
| PostgreSQL products | 100 |
| ClickHouse fact rows | 1,000,000 |
| Concurrent OLTP requests | 1,000 |
| Concurrent OLAP requests | 20 |

The ClickHouse fact table represents order-item level analytical data.

## Benchmark results

In a three-round GitHub Actions comparison, the median P95 for 1,000 order lookups alongside 20 reports fell from **310.1 ms to 219.6 ms** with prepared statements and bounded workers. The prepared burst finished the entire mixed batch fastest at **299.6 ms**. These timings cover direct database reads on one runner.

See the [performance comparison](docs/performance.md) for the matched workload, query plans, time spent waiting for connections and P95 results. The [performance workflow](https://github.com/SHEKHAR-IN-7898/htap-ecommerce-system/actions/workflows/htap-benchmark.yml) runs PostgreSQL and ClickHouse on a disposable runner.

### Historical concurrent HTAP benchmark

The table below preserves the earlier local Docker run, which submitted all orders and reports at once. The current runner reports queueing separately. Compare modes within a single new run to evaluate changes.

| Metric | OLTP / PostgreSQL | OLAP / ClickHouse |
|---|---:|---:|
| Requests | 1,000 | 20 |
| Average latency | 1541.458 ms | 1179.454 ms |
| P50 latency | 1662.198 ms | 1205.231 ms |
| P95 latency | 2342.076 ms | 1710.834 ms |
| P99 latency | 2414.565 ms | 1803.110 ms |
| Throughput | 410.24 QPS | — |

**Total concurrent duration:** 2437.601 ms  
**Completed requests:** 1,020

These are measured results from the current benchmark run. They should not be interpreted as a guarantee of production performance.

### Isolated OLTP benchmark

A separate point-query benchmark previously measured:

| Metric | Result |
|---|---:|
| Iterations | 1,000 |
| Average latency | 1.763 ms |
| P50 | 1.633 ms |
| P95 | 2.518 ms |
| P99 | 3.856 ms |
| Throughput | 566.49 queries/sec |

These historical runs use different request patterns. Their latency ratio alone cannot identify the cost of concurrent analytics.

### Isolated OLAP benchmark

Previously measured analytical query latencies:

| Query | Latency |
|---|---:|
| Total revenue | 25.516 ms |
| Revenue by category | 43.811 ms |
| Daily sales | 102.605 ms |
| Top products | 50.668 ms |
| Customer revenue | 32.348 ms |
| OLAP average | 50.990 ms |

These isolated measurements are separate from the original concurrent benchmark.

## Synchronization validation

The latest PostgreSQL change triggers and atomic ClickHouse table exchange validated:

| Check | PostgreSQL | ClickHouse |
|---|---:|---:|
| Rows | 1,000,000 | 1,000,000 |
| Revenue | 1,736,494,898.60 | 1,736,494,898.60 |

Validation:

- **Row count match:** PASS
- **Revenue match:** PASS
- **Consistency:** PASS
- **Synchronization duration:** 27,647.30 ms

## Backend API

The backend exposes:

| Endpoint | Purpose |
|---|---|
| `GET /metrics` | Prometheus query, connection pool and sync metrics |
| `GET /health` | PostgreSQL and ClickHouse readiness |
| `GET /api/products/:id` | PostgreSQL product lookup |
| `GET /api/analytics/overview` | Analytical overview |
| `GET /api/analytics/revenue-by-category` | Revenue grouped by category |
| `GET /api/analytics/daily-sales` | Daily sales trend |
| `GET /api/analytics/top-products` | Top products by revenue |

### Health check

`GET /health` checks both databases in parallel. HTTP 200 means PostgreSQL
answered and the configured ClickHouse user could query `fact_orders`.
The probe samples at most one row and accepts an empty table. It does not
check snapshot freshness or revenue consistency.

A failed check returns HTTP 503 with `status` set to `error`. The affected
field (`database` or `analytics`) changes to `unavailable`. For example,
during a ClickHouse outage, `database` remains `postgresql` and product
lookups can still work. Use this check for full-service readiness, not
as a process restart trigger.

Each probe query has a two-second timeout. PostgreSQL can also wait up to
five seconds for a pool connection. Regular analytics requests retain their
30-second timeout.

## Prometheus and Grafana

The [monitoring guide](docs/monitoring.md) covers setup, alerts and how to
interpret snapshot lag. The provisioned dashboard tracks P50 and P95 latency,
query failures, PostgreSQL pool usage and pending changes. Run the API on the
host and set `GRAFANA_ADMIN_PASSWORD` in your untracked root `.env` before starting.

```powershell
docker compose -f compose.monitoring.yml up -d
```

[Grafana dashboard](http://localhost:3000/d/htap-overview) · [Prometheus alerts](http://localhost:9090/alerts)

## Project structure

```text
htap-ecommerce-system/
├── backend/
│   ├── src/
│   │   ├── db.ts
│   │   └── server.ts
│   └── package.json
├── frontend/
│   ├── src/
│   ├── index.html
│   └── package.json
├── database/
│   ├── postgres/
│   └── clickhouse/
├── cdc/
│   ├── src/
│   │   └── sync.ts
│   └── package.json
├── benchmark/
│   ├── src/
│   │   ├── benchmark.ts
│   │   └── concurrent.ts
│   └── package.json
├── docs/
│   ├── architecture.md
│   └── benchmark-results.md
├── docker-compose.yml
├── .env.example
└── README.md
```

## Running locally

Use Node.js 24 for the benchmark and API. For a fresh benchmark, use empty, disposable database volumes. Existing Docker volumes retain their previous data and skip initialization. Earlier seeds could assign every item to a single product. Check the product count before comparing results.

### 1. Start databases

The scale seed resets the orders and order items tables. Sync builds a separate table and exchanges it with the live table after validation. Keep credentials in an untracked root `.env` file.

Copy the example only if you don't already have a local configuration.

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Set `DATABASE_URL` to match the PostgreSQL user, password, database and published port. Set `CLICKHOUSE_URL` to the HTTP endpoint (default `http://localhost:8123`) and check `CLICKHOUSE_DB`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD`.

```powershell
docker compose up -d
```

Check status:

```powershell
docker compose ps
```

### 2. Start the backend

```powershell
npm --prefix backend ci
npm --prefix backend test
npm --prefix backend run dev
```

Backend:

```text
http://localhost:4000
```

### 3. Start the frontend

```powershell
npm --prefix frontend install
npm --prefix frontend run dev
```

### 4. Run synchronization

```powershell
npm --prefix cdc ci
npm --prefix cdc run sync
```

The first run installs change tracking and copies the baseline. Subsequent
runs send only affected orders unless a rebuild is needed. Use
`npm --prefix cdc run sync -- --full` for a manual rebuild. See the
[upgrade steps, permissions and recovery guide](cdc/README.md) before using
existing databases. The worker needs the PostgreSQL analytics view and an
Atomic ClickHouse database.

For a [Docker background worker](cdc/README.md#docker-worker), start the
optional worker profile. It runs the scheduler and launches a fresh process
for each sync attempt. This starts the databases too if they are stopped.

```powershell
docker compose --profile worker up -d --build
docker compose --profile worker ps
```

To include the worker in [Prometheus and Grafana](docs/monitoring.md#worker-heartbeats),
set `GRAFANA_ADMIN_PASSWORD` in your root `.env` and run the following command.

```powershell
docker compose -f compose.monitoring.yml -f compose.worker-monitoring.yml up -d
```

The API and frontend still run on the host. For a foreground scheduler
instead, stop the Docker worker and run this in a separate terminal.

```powershell
npm --prefix cdc run sync:watch
```

The scheduler starts immediately and waits 60 seconds after each cycle.
It retries failed attempts and logs failures and recoveries. Set
`SYNC_WEBHOOK_URL` in the root `.env` for optional JSON notifications.
Stop the scheduler before benchmarking against a fixed snapshot.

### 5. Run benchmarks

Install the benchmark package separately. The unit tests and build run without a database.

```powershell
npm --prefix benchmark ci
npm --prefix benchmark test
npm --prefix benchmark run build
```

Wait for synchronization to finish. The mixed runner checks the actual order ID range and rejects empty or sparse ranges. Use a stable snapshot with no concurrent writes. For the reference workload, verify 500,000 orders, 1,000,000 facts and 100 distinct products in the order items.

Isolated benchmark:

```powershell
npm --prefix benchmark run benchmark
```

Run the bounded workload once, or compare all three modes in rotating order.

```powershell
npm --prefix benchmark run concurrent
$env:BENCH_REPEATS = "3"
npm --prefix benchmark run compare
```

The runner prints one JSON line for the configuration and query plan, then one per scenario. [Interpret the metrics and change concurrency](docs/performance.md#running-the-comparison).

## Engineering notes

### Why PostgreSQL + ClickHouse?

PostgreSQL is used for transactional consistency, point lookups and application-facing OLTP operations. ClickHouse is used for aggregation-heavy analytical workloads over the same business data.

### How are changes published?

The worker rebuilds affected orders in a private table, reuses untouched monthly partitions and checks row counts and revenue in cents before publication. A single table exchange keeps partial copies out of dashboard queries.

### Performance interpretation

The measured data shows that isolated and concurrent workloads behave differently. The project therefore reports both scenarios rather than presenting only the fastest isolated query numbers.

## Limitations

- Sync runs in batches. A refresh still scans data for verification, and a heavily edited month can require a large local rewrite.
- The recorded environments are local Docker and a disposable CI runner. Neither establishes production capacity.
- Concurrent OLTP latency increases substantially compared with isolated point-query measurements.
- No claim of guaranteed sub-second latency is made for the concurrent workload.
- Benchmark results can vary with CPU, memory, Docker configuration, disk performance and background system load.

## Future improvements

- PostgreSQL logical replication/WAL-based CDC.
- Durable event transport for streaming synchronization.
- Measure change backlog under sustained writes and tune the sync interval.
- Dedicated benchmark environments and repeated statistical runs.
- Connection-pool and query-plan tuning.
- Read replicas or additional OLAP capacity for higher concurrency.
- Visualize historical JSONL artifacts and track regressions across comparable runners.

## Academic evidence

See the [recorded benchmark measurements](docs/benchmark-results.md) for the original local run.

The report should use the exact measured values from that document and distinguish isolated benchmarks from concurrent HTAP benchmarks.
