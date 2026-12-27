import { Gauge, Histogram, Registry } from "@prometheus-io/client";
import type { RequestHandler } from "express";
import type { Pool } from "pg";

const registry = new Registry();
const registers = [registry];
const latency = new Histogram({
  name: "htap_query_duration_seconds",
  help: "API database call duration including client wait and response decoding.",
  labelNames: ["database", "operation", "outcome"] as const,
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers,
});

const reports = ["overview", "category", "daily", "top_products"] as const;
export type Report = typeof reports[number];

// Start at zero so a first failure is visible to rate() between scrapes.
for (const operation of ["product", ...reports]) {
  const database = operation === "product" ? "postgresql" : "clickhouse";
  for (const outcome of ["success", "error"]) {
    latency.zero({ database, operation, outcome });
  }
}

export async function measureQuery<T>(
  operation: Report | "product",
  run: () => Promise<T>,
): Promise<T> {
  const database = operation === "product" ? "postgresql" : "clickhouse";
  const finish = latency.startTimer({ database, operation });
  try {
    const result = await run();
    finish({ outcome: "success" });
    return result;
  } catch (error) {
    finish({ outcome: "error" });
    throw error;
  }
}

function gauge(name: string, help: string) {
  return new Gauge({ name: "htap_" + name, help, registers });
}

const active = gauge("pg_pool_active", "Checked-out API PostgreSQL connections.");
const idle = gauge("pg_pool_idle", "Idle API PostgreSQL connections.");
const total = gauge("pg_pool_open", "Open API PostgreSQL connections.");
const limit = gauge("pg_pool_max", "Configured API PostgreSQL connection limit.");
const waiting = gauge("pg_pool_waiting", "Requests queued for a PostgreSQL connection.");
const readable = gauge("sync_probe_up", "Whether the sync checkpoint could be read.");
const verified = gauge("sync_has_snapshot", "Whether a verified snapshot exists.");
const age = gauge("sync_snapshot_age_seconds", "Seconds since the last verified snapshot began.");
const lag = gauge("sync_lag_seconds", "Age of the oldest order created after the verified snapshot began.");
const failed = gauge("sync_failed", "Whether the latest sync attempt failed.");
const running = gauge("sync_running_seconds", "Elapsed time of a running sync, zero otherwise.");

export type Snapshot = {
  state: "never" | "running" | "failed" | "verified";
  age: number | null;
  lag: number | null;
  running: number;
};

// The first pending order uses idx_orders_created_at. No fact-table scan per scrape.
export async function readSnapshot(observer: Pool): Promise<Snapshot> {
  const result = await observer.query<Snapshot>(`
    SELECT state,
      EXTRACT(EPOCH FROM NOW() - verified_snapshot_at)::float8 AS age,
      CASE WHEN verified_snapshot_at IS NOT NULL THEN COALESCE(
        EXTRACT(EPOCH FROM NOW() - (
          SELECT created_at FROM orders
          WHERE created_at > verified_snapshot_at AND created_at <= NOW()
          ORDER BY created_at LIMIT 1
        )), 0
      )::float8 END AS lag,
      CASE WHEN state = 'running'
        THEN EXTRACT(EPOCH FROM NOW() - started_at)::float8 ELSE 0 END AS running
    FROM htap_sync_state WHERE singleton
  `);
  if (!result.rows.length) throw new Error("Missing sync checkpoint");
  return result.rows[0];
}

export function createMetricsHandler(
  pool: Pick<Pool, "totalCount" | "idleCount" | "waitingCount">,
  max: number,
  observe: () => Promise<Snapshot>,
): RequestHandler {
  let pending: Promise<string> | undefined;
  async function scrape() {
    // If the database is down, keep reporting application counters and pool pressure.
    const row = await observe().catch(() => undefined);
    readable.set(row ? 1 : 0);
    verified.set(row ? Number(row.age !== null) : NaN);
    failed.set(row ? Number(row.state === "failed") : NaN);
    running.set(row?.running ?? NaN);
    lag.set(row?.lag ?? NaN);
    age.set(row?.age ?? NaN);
    total.set(pool.totalCount);
    idle.set(pool.idleCount);
    active.set(pool.totalCount - pool.idleCount);
    limit.set(max);
    waiting.set(pool.waitingCount);
    return registry.metrics();
  }
  return async (_req, res) => {
    try {
      pending ??= scrape().finally(() => { pending = undefined; });
      const body = await pending;
      res.set("Cache-Control", "no-store").type(registry.contentType).send(body);
    } catch {
      res.sendStatus(500);
    }
  };
}
