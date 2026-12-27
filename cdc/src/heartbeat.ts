// Use elapsed time for liveness so a system clock adjustment cannot kill a worker.
export class Heartbeat {
  private readonly started = performance.now();
  private readonly startUnix = Date.now() / 1000;
  private lastBeat?: number;
  private lastUnix = 0;
  private lastSuccess = 0;
  private attempts = 0;
  private failures = 0;

  receive(message: unknown) {
    if (message === "heartbeat") {
      this.lastBeat = performance.now();
      this.lastUnix = Date.now() / 1000;
    } else if (message && typeof message === "object" && "result" in message) {
      this.attempts++;
      if (message.result === "ok") this.lastSuccess = Date.now() / 1000;
      else if (message.result !== "busy") this.failures++;
    }
  }

  healthy(now = performance.now()) {
    return this.lastBeat !== undefined && now - this.lastBeat < 15_000;
  }

  expired(now = performance.now()) {
    return now - (this.lastBeat ?? this.started) >= 45_000;
  }

  metrics() {
    return [
      "# HELP htap_worker_heartbeat_timestamp_seconds Last scheduler heartbeat in Unix seconds.",
      "# TYPE htap_worker_heartbeat_timestamp_seconds gauge",
      `htap_worker_heartbeat_timestamp_seconds ${this.lastUnix}`,
      "# HELP htap_worker_start_time_seconds Container supervisor start time in Unix seconds.",
      "# TYPE htap_worker_start_time_seconds gauge",
      `htap_worker_start_time_seconds ${this.startUnix}`,
      "# HELP htap_worker_last_success_timestamp_seconds Last successful attempt including no-ops, or zero.",
      "# TYPE htap_worker_last_success_timestamp_seconds gauge",
      `htap_worker_last_success_timestamp_seconds ${this.lastSuccess}`,
      "# HELP htap_worker_attempts_total Completed sync attempts including lock contention.",
      "# TYPE htap_worker_attempts_total counter",
      `htap_worker_attempts_total ${this.attempts}`,
      "# HELP htap_worker_failures_total Failed sync attempts excluding lock contention.",
      "# TYPE htap_worker_failures_total counter",
      `htap_worker_failures_total ${this.failures}`,
      "",
    ].join("\n");
  }
}
