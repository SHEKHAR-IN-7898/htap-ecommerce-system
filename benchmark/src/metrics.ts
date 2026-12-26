/** Nearest rank, with 0 and 100 mapped to the observed endpoints. */
export function percentile(values: readonly number[], p: number): number {
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new RangeError("Percentile must be between 0 and 100");
  }
  if (!values.length) throw new RangeError("No latency samples");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)];
}

export function average(values: readonly number[]): number {
  if (!values.length) throw new RangeError("No latency samples");
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
