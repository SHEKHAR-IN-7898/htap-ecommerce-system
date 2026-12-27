# HTAP Architecture

## Workload separation

### OLTP
PostgreSQL owns transactional writes and point reads:

- users
- products
- orders
- order_items

### OLAP
ClickHouse owns analytical reads over a denormalized fact table.

### Synchronization
PostgreSQL records changes in the writing transaction. The on-demand
[worker](../cdc/README.md) reads one repeatable snapshot and rebuilds
affected orders in a private ClickHouse table. Readers keep using the
previous generation until validation succeeds and the tables exchange
names. The worker then commits the queue acknowledgement and published
table UUID together in PostgreSQL. A UUID mismatch forces a full rebuild.

## Performance requirement

The assignment requires sub-second response times for point queries. We will measure:

- P50
- P95
- P99
- throughput
- synchronization lag

Results will be recorded only after benchmark execution.
