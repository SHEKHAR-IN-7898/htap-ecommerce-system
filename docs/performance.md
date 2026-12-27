# HTAP performance comparison

## Measured results

[GitHub Actions run 51945744291](https://github.com/SHEKHAR-IN-7898/htap-ecommerce-system/actions/runs/51945744291) tested [ae3e752](https://github.com/SHEKHAR-IN-7898/htap-ecommerce-system/commit/ae3e7521f4cd55f1c77ce7a529e98f2a19489333) on 26 December 2026. The Linux runner reported 4 logical CPUs and 15 GiB RAM. It used Node 24.24.0, PostgreSQL 16.16 and ClickHouse 24.12.6.70.

The test issued **1,000 order lookups and 20 reports per mixed batch**. Both databases agreed on 1,000,000 line items, 100 distinct products and 117,308,059,295 cents of revenue. The source had 500,000 orders. Each table cell below is the median of three round-level statistics, rounded to one decimal place. P95 is measured from the common start of the burst, including queueing.

| Mode | Order P95, orders only (ms) | Order P95, mixed (ms) | Mixed order QPS | Report P95, mixed (ms) | Mixed batch (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Burst | 142.3 | 310.1 | 3,100.3 | 348.5 | 349.9 |
| Prepared | 116.8 | 237.1 | 4,072.2 | 298.9 | 299.6 |
| Bounded | 115.0 | 219.6 | 4,376.2 | 326.3 | 328.8 |

**For order latency**, the bounded mode reduced median mixed P95 by 29.2% versus the matched burst and increased order throughput by 41.2%. Its three P95 measurements were 262.164, 219.568 and 196.146 ms. Only one fell below the exploratory 200 ms target.

**For completing the entire batch**, the prepared burst was fastest. Limiting the workers helped the median order result but delayed the last reports. The bounded mode changes both worker limits together. To separate those effects, hold the order limit at 10 and test 1, 2, 4 and 8 analytical workers on the same snapshot.

### Where the time went

| Mixed mode | P95 wait for worker (ms) | P95 connection acquisition (ms) | P95 query round trip (ms) |
| --- | ---: | ---: | ---: |
| Burst | 1.739 | 305.551 | 6.379 |
| Prepared | 1.359 | 233.437 | 4.224 |
| Bounded | 217.503 | 0.014 | 4.389 |

The sample lookup used the existing `orders_pkey` index. The bounded runner moves much of the wait from the connection pool to the worker queue. Reporting only the connection wait would hide that cost. The measured gains apply to this short, read-only benchmark on one shared runner. They do not establish API response times, a production service level or the speedup relative to an earlier laptop run.

[Orders-only output and query plan](results/51945744291/orders-only.jsonl) · [Mixed output and query plan](results/51945744291/mixed.jsonl)

### Two checks outside the timing loop

- The previous uncorrelated product draw produced one distinct product across a million items in a local PostgreSQL 16 reproduction. The corrected fixture draws once per item, checks product coverage and rolls back on a mismatch. Existing database volumes remain unchanged.
- In the API test, 50 overlapping identical report requests triggered one call to a local HTTP stub. The test also checks that subsequent requests fetch fresh results, distinct reports stay separate and a failed query can be retried.

## Running the comparison

Use the [local setup](../README.md#running-locally) with a disposable database and a completed snapshot. For an existing dataset, check that item counts and revenue match across engines, that order IDs are contiguous and that the expected products appear in the order items. Do not run the scale SQL against real orders. It truncates and replaces them.

```powershell
npm --prefix benchmark ci
npm --prefix benchmark test
npm --prefix benchmark run build
$env:BENCH_REPEATS = "3"
$env:OLAP_REQUESTS = "0"
node benchmark/dist/concurrent.js --compare > orders-only.jsonl
$env:OLAP_REQUESTS = "20"
node benchmark/dist/concurrent.js --compare > mixed.jsonl
```

The [GitHub workflow](../.github/workflows/htap-benchmark.yml) also runs on demand from Actions. It creates disposable PostgreSQL and ClickHouse services, publishes a snapshot with the sync worker and checks that an immediate retry transfers zero rows, and compares row counts, distinct products and revenue in cents before timing. The timed workload begins after sync and measures reads only. The historical result above used a direct CSV load. Download both JSONL files from the workflow artifact.

### Three modes

Each round runs the same list of order IDs and reports in each mode. The first mode rotates each round. The runner warms the PostgreSQL pool and executes each selected report once before timing. The five reports run in round-robin order. The seed controls order ID selection within a fixture. A fresh seed database has new random data.

| Mode | PostgreSQL | ClickHouse | Comparison |
| --- | --- | --- | --- |
| burst | All point lookups submitted, unnamed statements | All reports submitted | Matched control |
| prepared | Same burst, named statement per connection | Same burst | Effect of statement reuse |
| bounded | Named statements, limited workers | Limited workers | Additional effect of limiting outstanding work |

Compare each mode with and without analytics to investigate interference. The earlier [historical results](benchmark-results.md) used a different host, random queries, a different warm-up and a different timing denominator. They cannot establish a speedup for this change.

### Reading the JSON lines

The first line includes the dataset sizes, configuration and a sample PostgreSQL query plan. Each subsequent line represents one mode in one round. Times are in milliseconds.

- **completionMs** measures each completion from the common batch start, including all waiting. Use its P95 for burst latency comparisons.
- **dispatchMs** measures how long work waits before a worker starts it. **activeMs** covers the remainder, including client-side waits.
- **poolMs** measures PostgreSQL connection acquisition. **queryMs** covers the driver round trip after acquisition, including network time and decoding. Sample server timings are in the query plan. Percentiles of the parts do not add up to the percentile of the whole.
- **qps** uses the completion time of the last request in that workload. **batchMs** ends when both workloads finish. A faster order batch can still leave the dashboard waiting for a report.
- With 20 reports, nearest-rank P99 is the maximum. Use a larger sample before drawing conclusions about the analytical tail.

### Settings

| Variable | Default | Allowed values |
| --- | ---: | --- |
| OLTP_REQUESTS | 1000 | 1–10000 |
| OLAP_REQUESTS | 20 | 0–500, with 0 disabling ClickHouse |
| BENCH_PG_POOL | 10 | 1–64 |
| OLTP_CONCURRENCY | 10 | 1–256 in bounded mode |
| OLAP_CONCURRENCY | 2 | 1–32 in bounded mode |
| BENCH_SEED | 42 | 0–4294967295 |
| BENCH_REPEATS | 1 | 1–10 |

The API has its own `API_PG_POOL` limit (default 10, range 1–64 per process). Budget connections across all replicas. The product endpoint uses a named statement on each PostgreSQL connection. Check support for prepared statements if using an external connection proxy.

The four shared dashboard endpoints combine identical SQL requests only while a query is in flight, within one server process. Both failures and successes release the entry. No completed rows are cached. If adding tenant or user-specific queries, isolate them before using this mechanism. The database runner bypasses Express. Test the API behavior separately with `npm --prefix backend test`.
