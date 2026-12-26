import { average, percentile } from "./metrics.js";

export function integer(value: string | undefined, fallback: number, max: number, min = 1) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`Expected an integer in [${min}, ${max}]`);
  }
  return Number(value);
}

// The primary key is unique. A continuous range guarantees hits, even after a reseed.
export function orderIds(low: number, high: number, count: number, size: number, seed: number) {
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low < 1 ||
      count < 1 || high - low + 1 !== count) {
    throw new Error("Benchmark needs a nonempty, contiguous order ID range");
  }
  let state = seed;
  return Array.from({length: size}, () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return low + Math.floor(state / 2 ** 32 * count);
  });
}

export interface Sample {
  dispatchMs: number;
  activeMs: number;
  completionMs: number;
  poolMs?: number;
  queryMs?: number;
}

export function stats(values: number[]) {
  const rank = (p: number) => percentile(values, p);
  return { mean: average(values), p50: rank(50), p95: rank(95), p99: rank(99) };
}

export function summarize(samples: Sample[]) {
  const elapsedMs = Math.max(...samples.map(s => s.completionMs));
  const poolMs = samples.flatMap(s => s.poolMs ?? []);
  const queryMs = samples.flatMap(s => s.queryMs ?? []);
  return {
    requests: samples.length, elapsedMs, qps: 1000 * samples.length / elapsedMs,
    completionMs: stats(samples.map(s => s.completionMs)),
    dispatchMs: stats(samples.map(s => s.dispatchMs)),
    activeMs: stats(samples.map(s => s.activeMs)),
    ...(poolMs.length ? { poolMs: stats(poolMs), queryMs: stats(queryMs) } : {}),
  };
}

export type Job = (index: number) => Promise<void | { poolMs: number; queryMs: number }>;

// Treat every request as arriving at the same instant. Include time waiting for
// a worker in completionMs so throttling cannot hide the tail of a burst.
export async function runBatch(groups: { count: number; limit: number; job: Job }[]) {
  const started = performance.now();
  const stop = new AbortController();
  const workers: Promise<void>[] = [];
  const results = groups.map(({count, limit, job}) => {
    let cursor = 0;
    const samples: Sample[] = [];
    async function worker() {
      while (!stop.signal.aborted && cursor < count) {
        const index = cursor++;
        const issued = performance.now();
        try {
          const timing = await job(index);
          const finished = performance.now();
          samples[index] = {
            ...timing, dispatchMs: issued - started,
            activeMs: finished - issued, completionMs: finished - started,
          };
        } catch (error) {
          stop.abort(error);
        }
      }
    }
    for (let i = 0; i < Math.min(count, limit); i++) workers.push(worker());
    return samples;
  });
  await Promise.all(workers);
  stop.signal.throwIfAborted();
  return results;
}
