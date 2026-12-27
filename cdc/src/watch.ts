import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { schedule, settings, type Result } from "./scheduler.js";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

// A fresh process owns each attempt's DB sessions. Do not retry until it exits.
function runWorker(timeout: number): Promise<Result> {
  return new Promise(resolve => {
    const file = fileURLToPath(new URL("./sync.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", file], {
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
  if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL in the project .env");
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log(`Sync scheduler started. Interval ${config.interval / 1000}s, retries ${config.retries}, webhook ${config.webhook ? "on" : "off"}.`);
  await schedule(config, () => runWorker(config.timeout), stop.signal);
}

main().catch(error => {
  console.error("Scheduler stopped.", error instanceof Error ? error.message : "Unexpected error");
  process.exitCode = 1;
});
