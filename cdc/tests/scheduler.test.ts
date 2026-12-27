import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { settings, schedule, postNotice, type Result, type Notice } from "../src/scheduler.js";

const config = settings({ SYNC_WEBHOOK_URL: "https://example.invalid/private" });

test("defaults are bounded and unsafe settings fail without disclosing the URL", () => {
  assert.equal(config.interval, 60000);
  assert.equal(config.retries, 3);
  assert.equal(config.timeout, 900000);
  assert.equal(settings({ SYNC_MAX_RETRIES: "0" }).retries, 0);
  for (const env of [
    { SYNC_INTERVAL_SECONDS: "0" }, { SYNC_MAX_RETRIES: "9" },
    { SYNC_TIMEOUT_SECONDS: "1.5" }, { SYNC_RETRY_BASE_SECONDS: "-1" },
    { SYNC_WEBHOOK_URL: "http://example.org/private" },
    { SYNC_WEBHOOK_URL: "https://user:private@example.org" },
    { SYNC_WEBHOOK_URL: "private" },
  ]) assert.throws(() => settings(env), error => !String(error).includes("private"));
});

async function simulate(sequence: Result[], options = config, failFirst = false) {
  const stop = new AbortController();
  const notices: Notice[] = [];
  const waits: number[] = [];
  let active = false;
  await schedule(options, async () => {
    assert.equal(active, false);
    active = true;
    await Promise.resolve();
    active = false;
    assert.ok(sequence.length);
    return sequence.shift()!;
  }, stop.signal, async ms => {
    assert.equal(active, false);
    waits.push(ms);
    if (!sequence.length) stop.abort();
  }, async (_url, event) => {
    notices.push(event);
    if (failFirst && notices.length === 1) throw new Error("unavailable");
  });
  return { waits, notices };
}

test("transient failures back off and successful retries do not page", async () => {
  const result = await simulate(["failed", "timeout", "failed", "ok"]);
  assert.deepEqual(result.waits, [5000, 10000, 20000, 60000]);
  assert.deepEqual(result.notices, []);
});

test("exhaustion alerts once, lock contention cannot resolve it, success recovers once", async () => {
  const { waits, notices } = await simulate([
    "failed", "timeout", "failed", "failed", "busy", "permanent", "ok", "ok",
  ]);
  assert.deepEqual(waits, [5000, 10000, 20000, 60000, 60000, 60000, 60000, 60000]);
  assert.deepEqual(notices.map(n => [n.event, n.attempts]), [["sync_failed", 4], ["sync_recovered", 1]]);
});

test("webhook failure retries on the next cycle without repeating database work", async () => {
  const { waits, notices } = await simulate(["failed", "failed", "ok"], { ...config, retries: 0 }, true);
  assert.deepEqual(waits, [60000, 60000, 60000]);
  assert.deepEqual(notices.map(n => n.event), ["sync_failed", "sync_failed", "sync_recovered"]);
});

test("shutdown interrupts retry sleep and prevents another attempt", async () => {
  const stop = new AbortController();
  let calls = 0;
  setImmediate(() => stop.abort());
  await schedule(config, async () => { calls++; return "failed"; }, stop.signal);
  assert.equal(calls, 1);
});

test("HTTP notifications carry only the event and never follow redirects", async t => {
  const messages: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    messages.push(body);
    if (req.url === "/redirect") res.writeHead(307, { Location: "/unexpected" });
    else if (req.url === "/fail") res.writeHead(503);
    else res.writeHead(204);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = new URL(`http://127.0.0.1:${addr.port}/private`);
  const [notice] = (await simulate(["permanent"])).notices;
  await postNotice(url, notice);
  await assert.rejects(postNotice(new URL("/redirect", url), notice));
  await assert.rejects(postNotice(new URL("/fail", url), notice));
  assert.deepEqual(messages, Array(3).fill(JSON.stringify(notice)));
  assert.deepEqual(Object.keys(notice).sort(), ["attempts", "event", "result", "service", "timestamp"]);
});
