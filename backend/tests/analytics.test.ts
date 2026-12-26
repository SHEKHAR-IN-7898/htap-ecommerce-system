import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createAnalyticsClient } from "../src/analytics.js";

test("share simultaneous reports, separate different SQL, clear on success and failure", async t => {
  const requests: string[] = [];
  let fail = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    if (fail) return res.writeHead(503).end();
    res.end('{"orders":"5"}\n');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const query = createAnalyticsClient(`http://127.0.0.1:${address.port}`, "test", "default", "");
  const rows = await Promise.all(Array.from({ length: 50 }, () => query("SELECT 1")));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests, ["SELECT 1\nFORMAT JSONEachRow"]);
  for (const result of rows) assert.deepEqual(result, [{ orders: "5" }]);
  await Promise.all([query("SELECT 1"), query("SELECT 2")]);
  assert.equal(requests.length, 3);
  fail = true;
  await Promise.all([assert.rejects(query("SELECT 1"), /503/), assert.rejects(query("SELECT 1"), /503/)]);
  assert.equal(requests.length, 4);
  fail = false;
  await query("SELECT 1");
  assert.equal(requests.length, 5);
});
