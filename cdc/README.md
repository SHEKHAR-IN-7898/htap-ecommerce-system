# Incremental synchronization and atomic publication

Run these commands from the repository root with Node.js 24 and both databases
running. The API and worker use the same root `.env` settings.

```powershell
npm --prefix cdc ci
npm --prefix cdc run sync
```

Run the second command again after source changes. Use
`npm --prefix cdc run sync -- --full` to force a rebuild. The one-shot command exits
after one run. Use the optional scheduler below for repeated runs.

## Docker worker

Run from the repository root after checking the [upgrade steps](#upgrade-existing-databases).
Stop any foreground scheduler first. The worker starts a sync immediately,
including a baseline copy when no published checkpoint exists.

```powershell
docker compose --profile worker up -d --build
docker compose --profile worker ps
docker compose --profile worker logs --tail 50 -f sync-worker
```

The profile is optional. A plain `docker compose up -d` on a new installation
only starts the databases. The worker uses the Compose PostgreSQL and ClickHouse
services via internal DNS and the same `POSTGRES_*` and `CLICKHOUSE_*` credentials.
It ignores the host's `DATABASE_URL` and `CLICKHOUSE_URL`. Check that credentials
match any existing volumes. The container runs compiled JavaScript as a non-root
user with a read-only filesystem. Compose passes the schedule and optional
webhook settings below. Loopback addresses in a container refer to that container.

Use one scheduler per source. A second instance competes for the same lock
and will not increase throughput. The scheduler runs each attempt in a fresh
child process. The supervisor checks its heartbeat independently of the
databases. See [heartbeat metrics and alerts](../docs/monitoring.md#worker-heartbeats).

- If the scheduler crashes, the supervisor exits and Docker restarts the
  container under `unless-stopped`. A failed database call uses normal retry logic.
- If the scheduler freezes, the supervisor exits after 45 seconds without a
  heartbeat. An attempt exceeding its timeout receives SIGTERM. If that attempt
  still does not exit after ten seconds, the scheduler stops sending heartbeats.
- If the supervisor or Docker itself freezes, an independent Prometheus
  instance can report an outage. The in-container watchdog cannot recover
  a frozen host. The Docker health check alone does not restart a container.
- Stop intentionally with `docker compose --profile worker stop sync-worker`.
  Compose allows 16 minutes for the current attempt to finish. Increase
  `stop_grace_period` if you configure a longer attempt timeout. Start again
  with the original up command. Re-run it to apply configuration changes.

## Scheduled sync

After verifying the database configuration and upgrade steps, run this in a
dedicated terminal from the repository root.

```powershell
npm --prefix cdc run sync:watch
```

The first incremental cycle starts immediately. The next interval starts
after the previous cycle and its notification finish. The scheduler skips
a cycle when another worker holds the PostgreSQL advisory lock. A skip
does not resolve an existing incident. Each attempt runs in a fresh
process. Stopping the scheduler cancels pending waits. A termination signal
to the scheduler alone lets the current attempt finish or reach its timeout.

Set these optional values in the untracked root `.env` and restart the scheduler
to apply changes. No configuration entry starts the scheduler by itself.

| Setting | Default | Meaning |
|---|---:|---|
| `SYNC_INTERVAL_SECONDS` | 60 | Wait after each cycle, 1–86400 seconds |
| `SYNC_MAX_RETRIES` | 3 | Additional attempts after the first failure, 0–8 |
| `SYNC_RETRY_BASE_SECONDS` | 5 | First retry delay, 1–300 seconds. Doubles up to 300 seconds. |
| `SYNC_TIMEOUT_SECONDS` | 900 | Per-attempt process timeout, 1–86400 seconds |
| `SYNC_WEBHOOK_URL` | blank | Optional HTTPS endpoint for JSON events. HTTP is allowed on loopback for tests. |

By default a failed attempt is retried after 5, 10 and 20 seconds. Known
authentication and permission errors skip those retries. A timeout can
interrupt cleanup, so check for private staging tables after repeated
timeouts. Set the timeout above the longest expected full rebuild.

### Failure and recovery notifications

Logs include a `sync_failed` event after retries run out and a `sync_recovered`
event after the next success. With a configured webhook, the scheduler also
posts these state changes as JSON. The receiver should return HTTP 2xx within
five seconds. Redirects are rejected. A sample failure payload follows.

```json
{
  "service": "htap-sync",
  "event": "sync_failed",
  "timestamp": "2026-12-27T12:00:00.000Z",
  "attempts": 4,
  "result": "failed"
}
```

No SQL, raw errors or credentials go in the payload. Delivery is best effort.
If delivery fails, the next non-skipped cycle retries the current state only
if it still differs from the last delivered state. Successful notifications
are suppressed until the state changes. State is kept in memory and resets
on restart. A stopped scheduler cannot send alerts. Keep Prometheus monitoring
independent and use a process supervisor if unattended restarts are needed.

Run `npm --prefix cdc test` for database-free scheduler tests. The integration
test temporarily renames the source view on a disposable CI fixture only.

## Upgrade existing databases

1. Use the existing [analytics view](../database/postgres/003_analytics_view.sql).
   Apply [005_sync_state.sql](../database/postgres/005_sync_state.sql) and then
   [006_incremental_sync.sql](../database/postgres/006_incremental_sync.sql)
   as the PostgreSQL schema owner. Fresh Docker volumes run them automatically.
   The worker also installs missing tables if its role owns the schema and
   source tables. **Do not rerun the scale seed on existing data.**
2. Grant source writers INSERT on `htap_sync_changes`. The worker reads
   the view, orders, items and products, reads and deletes journal entries
   and reads, inserts and updates `htap_sync_state`. The API reads both
   monitoring tables. Use the same PostgreSQL search path for all roles.
3. Use the project's monthly MergeTree `fact_orders` in a single-node
   Atomic ClickHouse database. The worker needs access to table metadata
   and permission to create, read, insert, attach partitions, exchange and
   drop its tables. Keep this worker the only writer of the destination.
4. Run sync once to establish a baseline, even if an older snapshot exists.
   An empty, uninitialized source cannot replace an existing populated table.
   After initialization, intentional source deletes can publish an empty result.

## Processing a batch

- Triggers append changes in the transaction that edits orders, order items
  or product categories. A moved item queues both order IDs. A source
  truncation queues a rebuild. A rolled-back write leaves no change to copy.
- A session advisory lock admits one worker. PostgreSQL repeatable read
  fixes the source rows and visible journal entries for the entire run.
  Category changes expand to their affected orders. A batch above 50,000
  distinct order IDs falls back to a full refresh to bound the key set.
- For a small batch, ClickHouse attaches unaffected monthly partitions to
  a private table and copies unchanged rows within affected partitions.
  The worker streams current line items for changed orders in pages of
  10,000. Removing the old order first handles duplicates and deletions.
  With no pending changes and the same live table UUID, the worker exits
  without copying or exchanging a table.
- Before publication the worker compares total line count and exact revenue
  in cents with PostgreSQL. These checks cannot detect every field-level
  discrepancy. A single `EXCHANGE TABLES` publishes the complete candidate.
  Each query sees one generation. Separate dashboard requests can straddle
  the exchange.
- PostgreSQL commits the new table UUID and acknowledges only events visible
  in the original snapshot. Changes committed during the copy stay queued,
  including another edit to an order just copied.

## Failure and recovery

A failed build or validation leaves the previous table live. Fix the cause and
rerun sync. If publication succeeds but PostgreSQL commit fails, the new table
may already be visible. The next run detects the UUID mismatch and rebuilds.
The two databases do not share a distributed transaction.

Normal cleanup drops only this run's private tables. After a forced termination,
inspect any `fact_orders_stage_*` leftovers with the worker stopped before
removing them. The old generation is not a retained backup. Use a forced
rebuild to repair direct destination edits or after disabling triggers.

Allow storage for staging and budget for full aggregate scans during validation.
A small change can still rewrite a busy month. Long transactions retain old
PostgreSQL row versions. Watch queue lag and running time in the
[monitoring dashboard](../docs/monitoring.md).

The [integration workflow](../.github/workflows/monitoring.yml) modifies and
empties an isolated fixture to test concurrent writes, failed validation,
retries, deduplication, deletes and the rebuild path. Never run that fixture
test against a populated application database.
