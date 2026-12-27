// Run only on the disposable monitoring fixture after its initial sync.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { createClient } from "@clickhouse/client";

if (process.env.HTAP_TEST_FIXTURE !== "disposable") throw new Error("Disposable database required");
const pgClient = new pg.Client({ connectionString: process.env.DATABASE_URL });
const ch = createClient({
  url: process.env.CLICKHOUSE_URL, database: "htap_analytics",
  username: process.env.CLICKHOUSE_USER, password: process.env.CLICKHOUSE_PASSWORD,
});
const sql = (text: string) => pgClient.query(text);
async function read(query: string) {
  const result = await ch.query({ query, format: "JSONEachRow" });
  return result.json<Record<string, string>>();
}
async function live() {
  return (await read("SELECT toString(uuid) AS id FROM system.tables WHERE database=currentDatabase() AND name='fact_orders'"))[0].id;
}
async function sync(...flags: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/sync.ts", ...flags],
    { timeout: 90000 });
  console.log(stdout.trim());
  return stdout;
}

await pgClient.connect();
try {
  const initial = await live();
  assert.match(await sync(), /mode=noop/);
  assert.equal(await live(), initial);

  // Backdated rows, a duplicate product line and a bigint beyond JS safe range.
  const id = "9007199254740993";
  await sql(`
    INSERT INTO orders(id,user_id,total_amount,created_at) VALUES (${id},1,3.33,'2020-02-01 UTC');
    INSERT INTO order_items(order_id,product_id,quantity,unit_price)
    VALUES (${id},1,1,1.11),(${id},1,2,1.11)
  `);
  assert.match(await sync(), /mode=incremental transferred=2 reused_partitions=[1-9]/);
  const lines = () => read(`SELECT status, category, toString(total_amount) AS amount
    FROM fact_orders WHERE order_id=${id} ORDER BY quantity`);
  assert.deepEqual((await lines()).map(r => r.amount), ["1.11", "2.22"]);

  // Block just before publication while allowing another edit of the same order.
  await sql(`UPDATE orders SET status='packed', created_at='2021-03-01 UTC' WHERE id=${id}`);
  await sql("BEGIN");
  await sql("SELECT * FROM htap_sync_changes FOR UPDATE");
  const copy = sync();
  copy.catch(() => {}); // Await below after releasing the lock.
  try {
    for (let i = 0; ; i++) {
      const waiting = await sql(`SELECT 1 FROM pg_stat_activity WHERE
        query LIKE 'DELETE FROM htap_sync_changes%' AND wait_event_type='Lock'`);
      if (waiting.rowCount) break;
      if (i >= 300) throw new Error("Worker did not reach the publication barrier");
      await sql("SELECT pg_stat_clear_snapshot()");
      await sleep(100);
    }
    assert.equal((await lines())[0].status, "PENDING");
    await sql(`UPDATE orders SET status='sent' WHERE id=${id}`);
    await sql("COMMIT");
  } finally {
    await sql("ROLLBACK");
  }
  await copy;
  assert.equal((await lines())[0].status, "packed");
  assert.equal((await sql("SELECT * FROM htap_sync_changes")).rowCount, 1);
  assert.match(await sync(), /mode=incremental transferred=2/);
  assert.equal((await lines())[0].status, "sent");

  // Force a row-count mismatch after staging, while keeping the live table readable.
  const before = await live();
  await sql(`UPDATE order_items SET quantity=3 WHERE order_id=${id} AND quantity=2`);
  await sql(`ALTER VIEW order_analytics_source RENAME TO all_facts;
    CREATE VIEW order_analytics_source AS SELECT * FROM all_facts WHERE order_id <> ${id}`);
  await assert.rejects(sync(), /Staged row count or revenue mismatch/);
  assert.equal(await live(), before);
  assert.equal((await lines())[1].amount, "2.22");
  await sql("DROP VIEW order_analytics_source; ALTER VIEW all_facts RENAME TO order_analytics_source");
  await sync();
  assert.equal((await lines())[1].amount, "3.33");

  await sql("UPDATE products SET category='updated' WHERE id=1");
  await sync();
  assert.equal((await lines())[0].category, "updated");
  await sql(`UPDATE order_items SET order_id=1 WHERE order_id=${id} AND quantity=1`);
  await sync();
  assert.equal((await lines()).length, 1);
  await sql(`DELETE FROM orders WHERE id=${id}`);
  assert.match(await sync(), /mode=incremental transferred=0/);
  assert.equal((await lines()).length, 0);

  // Simulate a lost checkpoint after publication. A UUID mismatch forces a rebuild.
  await sql("UPDATE htap_sync_state SET published_uuid = gen_random_uuid()");
  assert.match(await sync(), /mode=full/);
  const rebuilt = await live();
  assert.match(await sync("--full"), /mode=full/);
  assert.notEqual(await live(), rebuilt);
  assert.deepEqual(await read("SELECT name FROM system.tables WHERE database=currentDatabase() AND startsWith(name,'fact_orders_stage_')"), []);
  // Only the disposable fixture is emptied. TRUNCATE must invalidate all old keys.
  await sql("TRUNCATE order_items");
  assert.match(await sync(), /mode=full transferred=0 .*items=0 cents=0/);
  assert.equal((await read("SELECT 1 FROM fact_orders LIMIT 1")).length, 0);
  console.log("Incremental publication, concurrent writes, rollback and recovery passed");
} finally {
  await pgClient.end();
  await ch.close();
}
