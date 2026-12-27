import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createServer } from "node:http";
import { createAnalyticsClient } from "../src/analytics.js";
import { createMetricsHandler, measureQuery, type Snapshot } from "../src/metrics.js";

test("metrics distinguish missing, pending, failed and unreadable snapshots", async t => {
  const pool = { totalCount: 8, idleCount: 3, waitingCount: 2 };
  const app = express();
  let available = true;
  let snapshot: Snapshot = { state: "never", age: null, lag: null, running: 0 };
  app.get("/metrics", createMetricsHandler(pool, 10, async () => {
    if (!available) throw new Error("private connection details");
    return snapshot;
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  async function scrape() {
    const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^text\/plain/);
    return response.text();
  }

  const initial = await scrape();
  assert.match(initial, /^htap_sync_has_snapshot 0$/m);
  assert.match(initial, /^htap_sync_lag_seconds NaN$/im);
  assert.match(initial, /^htap_pg_pool_active 5$/m);
  assert.match(initial, /^htap_pg_pool_idle 3$/m);
  assert.match(initial, /^htap_pg_pool_open 8$/m);
  assert.match(initial, /^htap_pg_pool_waiting 2$/m);
  assert.match(initial, /^htap_pg_pool_max 10$/m);

  snapshot = { state: "failed", age: 800, lag: 330, running: 0 };
  const stale = await scrape();
  assert.match(stale, /^htap_sync_failed 1$/m);
  assert.match(stale, /^htap_sync_lag_seconds 330$/m);
  assert.match(stale, /^htap_sync_snapshot_age_seconds 800$/m);
  available = false;
  const down = await scrape();
  assert.match(down, /^htap_sync_probe_up 0$/m);
  assert.match(down, /^htap_sync_lag_seconds NaN$/im);
  assert.doesNotMatch(down, /private connection details/);

  const stub = createServer((_req, res) => res.end('{"ok":1}'));
  stub.listen(0, "127.0.0.1");
  await once(stub, "listening");
  t.after(() => { stub.close(); stub.closeAllConnections(); });
  const target = stub.address();
  assert.ok(target && typeof target !== "string");
  const ch = createAnalyticsClient(`http://127.0.0.1:${target.port}`, "test", "default", "");
  await Promise.all([ch("secret SQL", 2000, "daily"), ch("secret SQL", 2000, "daily")]);
  await ch("probe");
  await assert.rejects(measureQuery("product", async () => { throw new Error("secret SQL"); }));
  const metrics = await scrape();
  assert.match(metrics, /htap_query_duration_seconds_count\{database="clickhouse",operation="daily",outcome="success"\} 1\n/);
  assert.match(metrics, /htap_query_duration_seconds_count\{database="postgresql",operation="product",outcome="error"\} 1\n/);
  assert.doesNotMatch(metrics, /secret SQL/);
});
