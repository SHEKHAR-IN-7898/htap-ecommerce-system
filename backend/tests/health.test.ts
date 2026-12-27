import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test, { type TestContext } from "node:test";
import express from "express";
import { createAnalyticsClient } from "../src/analytics.js";
import { createHealthHandler } from "../src/health.js";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

const now = new Date("2026-01-01T00:00:00Z");
async function fixture(t: TestContext) {
  const state = { postgres: true, code: 200, body: '{"sampled":1}', stall: false };
  const endpoint = await listen(t, createServer(async (req, res) => {
    let sql = "";
    for await (const part of req) sql += part;
    assert.equal(req.url, "/?database=analytics_test");
    assert.equal(req.headers["x-clickhouse-user"], "reader");
    assert.equal(req.headers["x-clickhouse-key"], "test-key");
    assert.match(sql, /FROM fact_orders LIMIT 1/);
    if (state.stall) return;
    res.writeHead(state.code).end(state.body);
  }));

  const app = express();
  const ch = createAnalyticsClient(endpoint, "analytics_test", "reader", "test-key");
  app.get("/health", createHealthHandler(async () => {
    if (!state.postgres) throw new Error("private database error");
    return now;
  }, ch));
  const api = await listen(t, createServer(app));

  async function check(databaseOk: boolean, analyticsOk: boolean) {
    const response = await fetch(api + "/health", { signal: AbortSignal.timeout(6000) });
    const ready = databaseOk && analyticsOk;
    assert.equal(response.status, ready ? 200 : 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      status: ready ? "ok" : "error",
      database: databaseOk ? "postgresql" : "unavailable",
      analytics: analyticsOk ? "clickhouse" : "unavailable",
      ...(databaseOk ? { timestamp: now.toISOString() } : {}),
    });
  }
  return { state, check };
}

test("health reports each failed dependency and recovers without a restart", async t => {
  const { state, check } = await fixture(t);
  await check(true, true);
  state.code = 503;
  await check(true, false);
  state.postgres = false;
  await check(false, false);
  state.code = 200;
  await check(false, true);
  state.postgres = true;
  state.body = '{"sampled":0}';
  await check(true, true);
});

test("health rejects denied access and invalid ClickHouse responses", async t => {
  const { state, check } = await fixture(t);
  state.code = 403;
  await check(true, false);
  state.code = 200;
  for (const body of ["", "invalid JSON", "{}", '{"sampled":2}']) {
    state.body = body;
    await check(true, false);
  }
});

test("a stalled ClickHouse probe times out and the next probe retries", async t => {
  const { state, check } = await fixture(t);
  state.stall = true;
  await check(true, false);
  state.stall = false;
  await check(true, true);
});
