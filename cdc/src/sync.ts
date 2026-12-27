import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { createClient } from "@clickhouse/client";
import { batches, initialize, planSync, SyncBusyError } from "./source.js";
import { reuseRows, tableId, verify } from "./warehouse.js";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

async function sync() {
  if (!process.env.DATABASE_URL && !process.env.PGHOST) throw new Error("Set DATABASE_URL or PGHOST");
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--full")) throw new Error("Usage: npm run sync -- [--full]");
  const source = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const ch = createClient({
    url: process.env.CLICKHOUSE_URL ?? "http://localhost:8123",
    database: process.env.CLICKHOUSE_DB ?? "htap_analytics",
    username: process.env.CLICKHOUSE_USER ?? "default",
    password: process.env.CLICKHOUSE_PASSWORD ?? "",
    request_timeout: 120_000,
    clickhouse_settings: {
      wait_end_of_query: 1, async_insert: 0,
      send_progress_in_http_headers: 1, http_headers_progress_interval_ms: "10000",
    },
  });
  const stage = "fact_orders_stage_" + randomUUID().replaceAll("-", "");
  const started = Date.now();
  let tracking = false;
  let staged = false;
  let incremental = false;

  try {
    await source.connect();
    await initialize(source);
    tracking = true;
    const liveId = await tableId(ch, "fact_orders");
    const plan = await planSync(source, liveId, args.includes("--full"));
    if (plan.mode === "noop") {
      await source.query("UPDATE htap_sync_state SET state = 'verified' WHERE singleton");
      await source.query("COMMIT");
      tracking = false;
      console.log("mode=noop transferred=0");
      return;
    }

    await ch.command({ query: `CREATE TABLE ${stage} AS fact_orders` });
    staged = true;
    const nextId = await tableId(ch, stage);
    incremental = plan.mode === "incremental";
    const reused = plan.ids ? await reuseRows(ch, stage, plan.ids) : 0;
    let transferred = 0;
    for await (const rows of batches(source, plan.ids)) {
      await ch.insert({ table: stage, values: rows, format: "JSONEachRow" });
      transferred += rows.length;
    }
    const totals = await verify(source, ch, stage);
    if (await tableId(ch, "fact_orders") !== liveId) {
      throw new Error("Destination changed during sync");
    }

    // This DELETE only sees the journal rows in our repeatable-read snapshot.
    // Both changes stay uncommitted until ClickHouse confirms publication.
    await source.query("DELETE FROM htap_sync_changes");
    await source.query(`
      UPDATE htap_sync_state SET state = 'verified', verified_snapshot_at = started_at,
        published_uuid = $1 WHERE singleton
    `, [nextId]);
    await ch.command({ query: `EXCHANGE TABLES fact_orders AND ${stage}` });
    await source.query("COMMIT");
    tracking = false;
    console.log(`mode=${plan.mode} transferred=${transferred} reused_partitions=${reused}`,
      `items=${totals.items} cents=${totals.cents} duration_ms=${Date.now() - started}`);
  } catch (error) {
    if (tracking) {
      await source.query("ROLLBACK").then(() =>
        source.query("UPDATE htap_sync_state SET state = 'failed' WHERE singleton"),
      ).catch(() => console.error("Could not persist the failure. Check sync status."));
    }
    throw error;
  } finally {
    // After a successful exchange the private name holds the previous generation.
    // Cleanup is best effort and never targets the public table.
    if (staged) {
      for (const name of incremental ? [stage + "_keys", stage] : [stage]) {
        await ch.command({ query: `DROP TABLE IF EXISTS ${name}` })
          .catch(() => console.error(`Could not remove ${name}`));
      }
    }
    await source.end();
    await ch.close();
  }
}

sync().catch(error => {
  if (error instanceof SyncBusyError) {
    console.warn(error.message);
    process.exitCode = 75;
    return;
  }
  console.error("Sync failed:", error instanceof Error ? error.message : error);
  // Do not rapidly retry known authentication and permission errors.
  const permanent = ["28P01", "28000", "42501", "516", "497"];
  process.exitCode = permanent.includes(String(error?.code)) ? 78 : 1;
});
