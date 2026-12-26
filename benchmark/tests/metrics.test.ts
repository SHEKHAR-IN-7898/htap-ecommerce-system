import { test } from "node:test";
import assert from "node:assert/strict";
import { average, percentile } from "../src/metrics.js";

test("nearest rank sorts numerically without mutating samples", () => {
  const sample = [100, 2, 7, 3];
  assert.equal(percentile(sample, 50), 3);
  assert.equal(percentile(sample, 0), 2);
  assert.equal(percentile(sample, 100), 100);
  assert.equal(average(sample), 28);
  assert.deepEqual(sample, [100, 2, 7, 3]);
});

test("20 analytical queries make P99 the maximum", () => {
  const sample = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.equal(percentile(sample, 95), 19);
  assert.equal(percentile(sample, 99), 20);
});

test("missing observations and invalid percentiles cannot look like valid timings", () => {
  assert.throws(() => average([]), RangeError);
  assert.throws(() => percentile([], 99), RangeError);
  for (const p of [-1, 101, NaN]) {
    assert.throws(() => percentile([1], p), RangeError);
  }
});
