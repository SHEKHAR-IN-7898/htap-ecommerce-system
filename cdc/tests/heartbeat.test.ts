import assert from "node:assert/strict";
import test from "node:test";
import { Heartbeat } from "../src/heartbeat.js";

test("start unready, become unhealthy before expiry, and recover on the next heartbeat", () => {
  const h = new Heartbeat();
  assert.equal(h.healthy(), false);
  assert.equal(h.expired(performance.now() + 46_000), true);
  h.receive("heartbeat");
  const now = performance.now();
  assert.equal(h.healthy(now), true);
  assert.equal(h.healthy(now + 16_000), false);
  assert.equal(h.expired(now + 44_000), false);
  assert.equal(h.expired(now + 46_000), true);
  h.receive("heartbeat");
  assert.ok(h.healthy());
});

test("failures and busy workers do not count as successful syncs or heartbeats", () => {
  const h = new Heartbeat();
  for (const result of ["failed", "timeout", "permanent", "busy"]) h.receive({ result });
  assert.equal(h.healthy(), false);
  assert.match(h.metrics(), /^htap_worker_last_success_timestamp_seconds 0$/m);
  h.receive("heartbeat");
  h.receive({ result: "ok" });
  const metrics = h.metrics();
  assert.match(metrics, /^htap_worker_attempts_total 5$/m);
  assert.match(metrics, /^htap_worker_failures_total 3$/m);
  assert.match(metrics, /^htap_worker_heartbeat_timestamp_seconds [1-9]/m);
  assert.match(metrics, /^htap_worker_last_success_timestamp_seconds [1-9]/m);
});
