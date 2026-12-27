# Incremental synchronization and atomic publication

Run these commands from the repository root with Node.js 24 and both databases
running. The API and worker use the same root `.env` settings.

```powershell
npm --prefix cdc ci
npm --prefix cdc run sync
```

Run the second command again after source changes. Use
`npm --prefix cdc run sync -- --full` to force a rebuild. This worker runs once
per invocation. No scheduler or WAL replication service is installed.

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
