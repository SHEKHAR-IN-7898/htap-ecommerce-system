import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { integer, orderIds, runBatch, summarize } from "../src/workload.js";

test("deterministic lookups use live bounds, reject empty or sparse datasets", () => {
  const ids = orderIds(81, 86, 6, 200, 5);
  assert.deepEqual(ids, orderIds(81, 86, 6, 200, 5));
  assert.ok(ids.every(n => n >= 81 && n <= 86));
  assert.equal(new Set(ids).size, 6);
  assert.throws(() => orderIds(1, 7, 6, 20, 42));
  assert.throws(() => orderIds(0, 0, 0, 20, 42));
});
test("bounded settings reject invalid limits", () => {
  assert.equal(integer(undefined, 10, 64), 10);
  for (const s of ["", "0", "6.5", "-1", "65", "NaN"]) assert.throws(() => integer(s, 10, 64));
});
test("worker limit is respected, all requests run once and wait is included", async () => {
  const seen = new Set<number>();
  let active = 0, peak = 0;
  const [batch] = await runBatch([{count: 21, limit: 3, job: async i => {
    peak = Math.max(peak, ++active);
    seen.add(i);
    await tick();
    active--;
  }}]);
  assert.equal(peak, 3);
  assert.equal(seen.size, 21);
  assert.equal(batch.length, 21);
  assert.ok(batch[3].dispatchMs >= batch[0].completionMs);
  for (const s of batch) assert.ok(Math.abs(s.completionMs - s.dispatchMs - s.activeMs) < 1e-6);
});
test("each workload uses its own completion time, including out-of-order results", () => {
  const result = summarize([400, 100].map(ms => ({completionMs:ms, activeMs:ms, dispatchMs:0})));
  assert.equal(result.qps, 5);
  assert.equal(result.elapsedMs, 400);
});
test("first failure stops new work and drains outstanding requests", async () => {
  let finished = 0;
  await assert.rejects(runBatch([{count: 100, limit: 2, job: async i => {
    if (i === 0) throw Error("offline");
    await tick();
    finished++;
  }}]), /offline/);
  assert.equal(finished, 1);
});
