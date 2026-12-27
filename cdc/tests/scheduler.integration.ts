// Only the CI fixture may be changed. The notification receiver is loopback-only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import type { Notice } from "../src/scheduler.js";

test("the scheduled worker retries a failed copy and publishes after recovery", { timeout: 60000 }, async t => {
  assert.equal(process.env.HTAP_TEST_FIXTURE, "disposable");
  assert.equal(process.env.CI, "true");
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const sql = (text: string) => db.query(text);
  const generation = async () => (await sql("SELECT published_uuid FROM htap_sync_state")).rows[0].published_uuid;
  const before = await generation();
  assert.ok(before);
  await sql("UPDATE orders SET status = 'scheduled' WHERE id = 1");
  await sql("ALTER VIEW order_analytics_source RENAME TO paused_for_test");
  let paused = true;
  t.after(async () => {
    if (paused) await sql("ALTER VIEW paused_for_test RENAME TO order_analytics_source");
    await db.end();
  });

  const events: Notice[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    events.push(JSON.parse(body));
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const worker = spawn(process.execPath, ["--import", "tsx", "src/watch.ts"], {
    env: {
      ...process.env,
      SYNC_INTERVAL_SECONDS: "2", SYNC_MAX_RETRIES: "1", SYNC_RETRY_BASE_SECONDS: "1",
      SYNC_WEBHOOK_URL: `http://127.0.0.1:${addr.port}/notify`,
    },
    stdio: "inherit",
  });
  const exited = once(worker, "exit");
  try {
    async function waitFor(count: number) {
      for (let i = 0; i < 240 && events.length < count; i++) {
        assert.equal(worker.exitCode, null);
        await sleep(100);
      }
      assert.equal(events.length, count);
    }
    await waitFor(1);
    assert.equal(events[0].event, "sync_failed");
    assert.equal(events[0].attempts, 2);
    assert.equal(await generation(), before);
    await sql("ALTER VIEW paused_for_test RENAME TO order_analytics_source");
    paused = false;
    await waitFor(2);
    assert.equal(events[1].event, "sync_recovered");
    assert.equal(events[1].attempts, 1);
    assert.notEqual(await generation(), before);
    assert.equal((await sql("SELECT 1 FROM htap_sync_changes LIMIT 1")).rowCount, 0);
  } finally {
    worker.kill("SIGTERM");
    server.close();
    server.closeAllConnections();
    const [code] = await exited;
    assert.equal(code, 0);
  }
});
