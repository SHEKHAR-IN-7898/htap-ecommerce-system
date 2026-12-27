import { setTimeout as sleep } from "node:timers/promises";

export type Result = "ok" | "busy" | "failed" | "timeout" | "permanent";
export type Notice = {
  service: "htap-sync";
  event: "sync_failed" | "sync_recovered";
  timestamp: string;
  attempts: number;
  result: Result;
};

export function settings(env: NodeJS.ProcessEnv) {
  function integer(key: string, fallback: number, min: number, max: number) {
    const raw = env[key] ?? String(fallback);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) {
      throw new Error(`${key} must be an integer from ${min} to ${max}`);
    }
    return n;
  }
  let webhook: URL | undefined;
  if (env.SYNC_WEBHOOK_URL) {
    try {
      webhook = new URL(env.SYNC_WEBHOOK_URL);
    } catch {
      throw new Error("Invalid SYNC_WEBHOOK_URL");
    }
    const local = ["127.0.0.1", "[::1]", "localhost"].includes(webhook.hostname);
    if (webhook.username || webhook.password ||
        !(webhook.protocol === "https:" || (local && webhook.protocol === "http:"))) {
      throw new Error("Use HTTPS for SYNC_WEBHOOK_URL without embedded credentials");
    }
  }
  return {
    interval: integer("SYNC_INTERVAL_SECONDS", 60, 1, 86400) * 1000,
    retries: integer("SYNC_MAX_RETRIES", 3, 0, 8),
    backoff: integer("SYNC_RETRY_BASE_SECONDS", 5, 1, 300) * 1000,
    timeout: integer("SYNC_TIMEOUT_SECONDS", 900, 1, 86400) * 1000,
    webhook,
  };
}

export async function postNotice(url: URL, notice: Notice) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(notice),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("Webhook rejected notification");
}

async function wait(ms: number, signal: AbortSignal) {
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

export async function schedule(
  config: ReturnType<typeof settings>,
  run: () => Promise<Result>,
  signal: AbortSignal,
  pause = wait,
  send = postNotice,
) {
  let failing = false;
  let notified = false;
  while (!signal.aborted) {
    let attempts = 1;
    let result = await run();
    while ((result === "failed" || result === "timeout") && attempts <= config.retries) {
      const ms = Math.min(config.backoff * 2 ** (attempts - 1), 300_000);
      if (signal.aborted) return;
      console.warn(`Sync attempt ${attempts} ended with ${result}. Retrying in ${ms / 1000}s.`);
      await pause(ms, signal);
      if (signal.aborted) return;
      attempts++;
      result = await run();
    }

    if (result === "busy") {
      // A different worker owns the lock. This is neither a failure nor a recovery.
      console.log("Sync already running. Skipping this cycle.");
    } else {
      const failed = result !== "ok";
      const notice: Notice = {
        service: "htap-sync", event: failed ? "sync_failed" : "sync_recovered",
        attempts, result, timestamp: new Date().toISOString(),
      };
      if (failing !== failed) {
        failing = failed;
        if (failed) console.error(JSON.stringify(notice));
        else console.log(JSON.stringify(notice));
      }
      // On delivery failure retry the current state next cycle, never the database work.
      if (config.webhook && notified !== failed) {
        try {
          await send(config.webhook, notice);
          notified = failed;
        } catch {
          console.error("Sync notification delivery failed. Check the webhook configuration.");
        }
      }
    }
    if (!signal.aborted) await pause(config.interval, signal);
  }
}
