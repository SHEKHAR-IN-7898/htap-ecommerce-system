import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { schedule, settings, type Result } from "./scheduler.js";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

// A fresh process owns each attempt's DB sessions. Do not retry until it exits.
function runWorker(timeout: number): Promise<Result> {
  return new Promise(resolve => {
    const development = import.meta.url.endsWith(".ts");
    const file = fileURLToPath(new URL(development ? "./sync.ts" : "./sync.js", import.meta.url));
    const args = development ? ["--import", "tsx", file] : [file];
    const child = spawn(process.execPath, args, {
      stdio: "inherit", timeout, killSignal: "SIGTERM",
    });
    child.once("error", () => console.error("Could not start or stop the sync process."));
    child.once("close", (code, signal) => {
      if (code === 0) resolve("ok");
      else if (code === 75) resolve("busy");
      else if (code === 78) resolve("permanent");
      else if (signal === "SIGTERM" && child.killed) resolve("timeout");
      else resolve("failed");
    });
  });
}

async function main() {
  const config = settings(process.env);
  if (!process.env.DATABASE_URL && !process.env.PGHOST) throw new Error("Set DATABASE_URL or PGHOST");
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log(`Sync scheduler started. Interval ${config.interval / 1000}s, retries ${config.retries}, webhook ${config.webhook ? "on" : "off"}.`);
  // Only the container supervisor supplies an IPC channel. Stay alive during
  // backoff and long copies, but stop heartbeats if a timed-out child never exits.
  let deadline = Infinity;
  function heartbeat() {
    if (process.connected && performance.now() < deadline) process.send?.("heartbeat");
  }
  heartbeat();
  const timer = setInterval(heartbeat, 5000).unref();
  try {
    await schedule(config, async () => {
      deadline = performance.now() + config.timeout + 10_000;
      const result = await runWorker(config.timeout);
      deadline = Infinity;
      if (process.connected) process.send?.({ result });
      return result;
    }, stop.signal);
  } finally {
    clearInterval(timer);
  }
}

main().catch(error => {
  console.error("Scheduler stopped.", error instanceof Error ? error.message : "Unexpected error");
  process.exitCode = 1;
});
